const express = require('express');
const {
  DECIMAL_COLUMNS,
  buildQuotationLineItems,
  maximumDecimalValue,
  maximumScaledValue
} = require('../quotation-domain');
const {
  QuotationLifecycleError,
  submitQuotation
} = require('../quotation-lifecycle');
const { isSubmissionDeadlineOpen } = require('../rfq-lifecycle');

const MAX_2DP_VALUE = maximumDecimalValue(DECIMAL_COLUMNS.lineUnitPrice, 2);

function isValidTwoDecimalInput(raw, { allowZero = false } = {}) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(raw).trim());
  if (!match) return false;
  const whole = match[1].replace(/^0+(?=\d)/, '') || '0';
  const frac = (match[2] || '').padEnd(2, '0');
  const cents = BigInt(whole) * 100n + BigInt(frac);
  const maxCents = maximumScaledValue(DECIMAL_COLUMNS.lineUnitPrice, 2);
  if (cents > maxCents) return false;
  return allowZero ? cents >= 0n : cents > 0n;
}

function getTaipeiTodayYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function createSupplierRouter({ db, requireSupplier }) {
  const router = express.Router();

  router.use(requireSupplier);

  // --- 1. VIRTUAL SHELF ---
  router.get('/shelf', async (req, res) => {
    try {
      const [items] = await db.execute(
        `SELECT shelf_item_id, item_name, specification, unit_code,
                CAST(reference_unit_price_twd AS CHAR) AS reference_unit_price_twd,
                CAST(available_qty AS CHAR) AS available_qty,
                is_active
         FROM provider_shelf_items
         WHERE provider_id = ?
         ORDER BY shelf_item_id DESC`,
        [req.supplier.providerId]
      );
      return res.render('supplier-shelf', {
        supplier: req.supplier,
        maxDecimalValue: MAX_2DP_VALUE,
        items: items.map(row => ({
          ...row,
          active: Number(row.is_active) === 1
        }))
      });
    } catch (err) {
      console.error('Supplier shelf error:', err.code || err.message);
      return res.status(500).send('Could not load virtual shelf.');
    }
  });

  router.post('/shelf', async (req, res) => {
    const itemName = String(req.body.item_name || '').trim();
    const specification = String(req.body.specification || '').trim();
    const unitCode = String(req.body.unit_code || 'UNIT').trim() || 'UNIT';
    const priceRaw = String(req.body.reference_unit_price_twd || '').trim();
    const qtyRaw = String(req.body.available_qty || '').trim();

    if (
      !itemName || itemName.length > 255 ||
      specification.length > 500 ||
      unitCode.length > 30 ||
      !isValidTwoDecimalInput(priceRaw, { allowZero: true }) ||
      (qtyRaw !== '' && !isValidTwoDecimalInput(qtyRaw, { allowZero: true }))
    ) {
      return res.status(400).send('Invalid shelf item input or exceeds column precision.');
    }

    try {
      await db.execute(
        `INSERT INTO provider_shelf_items
          (provider_id, item_name, specification, unit_code, reference_unit_price_twd, available_qty, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [
          req.supplier.providerId,
          itemName,
          specification || null,
          unitCode,
          priceRaw,
          qtyRaw === '' ? null : qtyRaw
        ]
      );
      return res.redirect(303, '/supplier/shelf');
    } catch (err) {
      console.error('Create shelf item error:', err.code || err.message);
      return res.status(500).send('Could not add shelf item.');
    }
  });

  router.post('/shelf/:itemId/delete', async (req, res) => {
    const itemId = Number(req.params.itemId);
    if (!Number.isSafeInteger(itemId) || itemId < 1) {
      return res.status(400).send('Invalid shelf item ID.');
    }
    try {
      await db.execute(
        `DELETE FROM provider_shelf_items
         WHERE shelf_item_id = ? AND provider_id = ?`,
        [itemId, req.supplier.providerId]
      );
      return res.redirect(303, '/supplier/shelf');
    } catch (err) {
      console.error('Delete shelf item error:', err.code || err.message);
      return res.status(500).send('Could not remove shelf item.');
    }
  });

  // --- 2. RECEIVED RFQs ---
  router.get('/rfqs', async (req, res) => {
    try {
      const todayTaipei = getTaipeiTodayYmd();
      const [rows] = await db.execute(
        `SELECT r.rfq_id, r.title, r.status,
                DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
                inv.invitation_id,
                req.title AS requirement_title,
                req.status AS requirement_status,
                p.status AS project_status,
                q.quotation_id,
                q.status AS quotation_status,
                q.verification_status
         FROM rfq_invitations inv
         JOIN rfqs r ON r.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = r.requirement_id
         JOIN projects p ON p.project_id = req.project_id
         LEFT JOIN quotations q ON q.invitation_id = inv.invitation_id
         WHERE inv.provider_id = ?
           AND r.status = 'SENT'
           AND req.status = 'READY'
           AND p.status = 'ACTIVE'
           AND (r.response_deadline IS NULL OR r.response_deadline >= ?)
         ORDER BY r.rfq_id DESC`,
        [req.supplier.providerId, todayTaipei]
      );
      return res.render('supplier-rfqs', {
        supplier: req.supplier,
        todayTaipei,
        rfqs: rows.map(row => ({
          ...row,
          can_submit:
            row.status === 'SENT' &&
            row.requirement_status === 'READY' &&
            row.project_status === 'ACTIVE' &&
            (row.response_deadline == null || isSubmissionDeadlineOpen(row.response_deadline))
        }))
      });
    } catch (err) {
      console.error('Supplier RFQs list error:', err.code || err.message);
      return res.status(500).send('Could not load received RFQs.');
    }
  });

  // --- 3. QUOTATION PREPARATION & SUBMISSION ---
  router.get('/rfqs/:rfqId/quotation', async (req, res) => {
    const rfqId = Number(req.params.rfqId);
    if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
      return res.status(400).send('Invalid RFQ ID.');
    }

    try {
      const [invRows] = await db.execute(
        `SELECT inv.invitation_id, r.rfq_id, r.requirement_id, r.title, r.status,
                DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
                req.title AS requirement_title,
                req.status AS requirement_status,
                p.status AS project_status
         FROM rfq_invitations inv
         JOIN rfqs r ON r.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = r.requirement_id
         JOIN projects p ON p.project_id = req.project_id
         WHERE r.rfq_id = ? AND inv.provider_id = ?
         LIMIT 1`,
        [rfqId, req.supplier.providerId]
      );
      if (invRows.length === 0) {
        return res.status(404).send('RFQ invitation not found.');
      }

      const rfq = invRows[0];
      const [reqItems] = await db.execute(
        `SELECT ri.item_id AS requirement_item_id, ri.line_no, ri.item_description,
                CAST(ri.required_qty AS CHAR) AS required_qty, u.unit_code
         FROM requirement_items ri
         JOIN units u ON u.unit_id = ri.unit_id
         WHERE ri.requirement_id = ?
         ORDER BY ri.line_no`,
        [rfq.requirement_id]
      );

      const [existingQuotes] = await db.execute(
        `SELECT quotation_id, status, verification_status, notes,
                CAST(total_amount_twd AS CHAR) AS total_amount_twd
         FROM quotations
         WHERE invitation_id = ?
         LIMIT 1`,
        [rfq.invitation_id]
      );

      let existingLineMap = new Map();
      const quotation = existingQuotes[0] || null;
      if (quotation) {
        const [qItems] = await db.execute(
          `SELECT requirement_item_id,
                  CAST(offered_quantity AS CHAR) AS offered_quantity,
                  CAST(unit_price_twd AS CHAR) AS unit_price_twd,
                  DATE_FORMAT(proposed_delivery_date, '%Y-%m-%d') AS proposed_delivery_date,
                  item_note
           FROM quotation_items
           WHERE quotation_id = ?`,
          [quotation.quotation_id]
        );
        existingLineMap = new Map(qItems.map(i => [Number(i.requirement_item_id), i]));
      }

      const [shelfItems] = await db.execute(
        `SELECT shelf_item_id, item_name, unit_code,
                CAST(reference_unit_price_twd AS CHAR) AS reference_unit_price_twd
         FROM provider_shelf_items
         WHERE provider_id = ? AND is_active = 1
         ORDER BY item_name`,
        [req.supplier.providerId]
      );

      const editable =
        rfq.status === 'SENT' &&
        rfq.requirement_status === 'READY' &&
        rfq.project_status === 'ACTIVE' &&
        (rfq.response_deadline == null || isSubmissionDeadlineOpen(rfq.response_deadline)) &&
        (!quotation || (quotation.status === 'DRAFT' && quotation.verification_status === 'UNVERIFIED'));

      return res.render('supplier-quotation-form', {
        supplier: req.supplier,
        rfq,
        quotation,
        editable,
        maxDecimalValue: MAX_2DP_VALUE,
        shelfItems,
        items: reqItems.map(item => {
          const saved = existingLineMap.get(Number(item.requirement_item_id));
          return {
            ...item,
            offered_quantity: saved ? saved.offered_quantity : '',
            unit_price_twd: saved ? saved.unit_price_twd : '',
            proposed_delivery_date: saved ? (saved.proposed_delivery_date || '') : '',
            item_note: saved ? (saved.item_note || '') : ''
          };
        })
      });
    } catch (err) {
      console.error('Load quotation form error:', err.code || err.message);
      return res.status(500).send('Could not load quotation form.');
    }
  });

  router.post('/rfqs/:rfqId/quotation', async (req, res) => {
    const rfqId = Number(req.params.rfqId);
    const action = req.body.action === 'submit' ? 'submit' : 'draft';
    const notes = String(req.body.notes || '').trim();

    if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
      return res.status(400).send('Invalid RFQ ID.');
    }
    if (notes.length > 500) {
      return res.status(400).send('Quotation notes must be 500 characters or fewer.');
    }

    let connection;
    let savedQuotationId = null;

    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      const [rfqRows] = await connection.execute(
        `SELECT r.rfq_id, r.requirement_id, r.status,
                DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
                inv.invitation_id,
                req.status AS requirement_status,
                p.status AS project_status
         FROM rfqs r
         JOIN rfq_invitations inv
           ON inv.rfq_id = r.rfq_id AND inv.provider_id = ?
         JOIN requirements req
           ON req.requirement_id = r.requirement_id
         JOIN projects p
           ON p.project_id = req.project_id
         WHERE r.rfq_id = ?
         FOR UPDATE`,
        [req.supplier.providerId, rfqId]
      );

      if (rfqRows.length === 0) {
        await connection.rollback();
        return res.status(403).send('Not invited to this RFQ or RFQ not found.');
      }

      const rfq = rfqRows[0];
      if (rfq.status !== 'SENT') {
        await connection.rollback();
        return res.status(409).send(`Cannot modify quotation when RFQ status is ${rfq.status}.`);
      }
      if (rfq.requirement_status !== 'READY' || rfq.project_status !== 'ACTIVE') {
        await connection.rollback();
        return res.status(409).send('The source requirement or project is not ready for quotation.');
      }
      if (rfq.response_deadline != null && !isSubmissionDeadlineOpen(rfq.response_deadline)) {
        await connection.rollback();
        return res.status(409).send('RFQ deadline in Asia/Taipei has passed.');
      }

      const [validReqItems] = await connection.execute(
        `SELECT item_id FROM requirement_items WHERE requirement_id = ?`,
        [rfq.requirement_id]
      );
      const allowedIds = new Set(validReqItems.map(r => Number(r.item_id)));

      const [existingQuotes] = await connection.execute(
        `SELECT quotation_id, status, verification_status
         FROM quotations
         WHERE invitation_id = ?
         FOR UPDATE`,
        [rfq.invitation_id]
      );

      let existingQuantities = new Map();
      if (existingQuotes.length > 0) {
        if (
          existingQuotes[0].status !== 'DRAFT' ||
          existingQuotes[0].verification_status !== 'UNVERIFIED'
        ) {
          await connection.rollback();
          return res.status(409).send('Submitted quotation cannot be modified.');
        }
        const [prevLines] = await connection.execute(
          `SELECT requirement_item_id, CAST(offered_quantity AS CHAR) AS offered_quantity
           FROM quotation_items
           WHERE quotation_id = ?`,
          [existingQuotes[0].quotation_id]
        );
        existingQuantities = new Map(
          prevLines.map(l => [Number(l.requirement_item_id), l.offered_quantity])
        );
      }

      const built = buildQuotationLineItems(req.body, allowedIds, { existingQuantities });
      if (built.error) {
        await connection.rollback();
        return res.status(400).send(built.error);
      }

      const firstLine = built.items[0];
      const headerQty = firstLine.offeredQuantity;
      const headerPrice = firstLine.unitPriceTwd;

      if (existingQuotes.length > 0) {
        savedQuotationId = Number(existingQuotes[0].quotation_id);
        await connection.execute(
          `UPDATE quotations
           SET offered_quantity = ?,
               unit_price = ?,
               total_amount_twd = ?,
               notes = ?,
               status = 'DRAFT',
               verification_status = 'UNVERIFIED'
           WHERE quotation_id = ?`,
          [headerQty, headerPrice, built.totalAmountTwd, notes || null, savedQuotationId]
        );
        await connection.execute(
          `DELETE FROM quotation_items WHERE quotation_id = ?`,
          [savedQuotationId]
        );
      } else {
        const [ins] = await connection.execute(
          `INSERT INTO quotations
            (invitation_id, offered_quantity, unit_price, total_amount_twd, notes, status, verification_status)
           VALUES (?, ?, ?, ?, ?, 'DRAFT', 'UNVERIFIED')`,
          [rfq.invitation_id, headerQty, headerPrice, built.totalAmountTwd, notes || null]
        );
        savedQuotationId = Number(ins.insertId);
      }

      for (const line of built.items) {
        await connection.execute(
          `INSERT INTO quotation_items
            (quotation_id, requirement_item_id, offered_quantity, unit_price_twd, subtotal_twd, proposed_delivery_date, item_note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            savedQuotationId,
            line.requirementItemId,
            line.offeredQuantity,
            line.unitPriceTwd,
            line.subtotalTwd,
            line.proposedDeliveryDate,
            line.itemNote
          ]
        );
      }

      await connection.commit();
    } catch (err) {
      if (connection) await connection.rollback();
      console.error('Save supplier quotation draft error:', err.code || err.message);
      return res.status(500).send('Could not save quotation.');
    } finally {
      if (connection) connection.release();
    }

    if (action === 'submit') {
      try {
        await submitQuotation(db, {
          quotationId: savedQuotationId,
          authenticatedProviderId: req.supplier.providerId
        });
      } catch (err) {
        if (err instanceof QuotationLifecycleError) {
          return res.status(err.status).send(err.message);
        }
        console.error('Submit quotation lifecycle error:', err.code || err.message);
        return res.status(500).send('Could not submit quotation.');
      }
    }

    return res.redirect(303, `/supplier/rfqs/${rfqId}/quotation`);
  });

  return router;
}

module.exports = { createSupplierRouter };