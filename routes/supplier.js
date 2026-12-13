const express = require('express');

const MONEY_2DP_PATTERN = /^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/;

function toTwoDecimalString(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return (Math.round(num * 100) / 100).toFixed(2);
}

function getTaipeiTodayYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function isWithinTaipeiDeadline(deadlineYmd) {
  if (!deadlineYmd) return true;
  const normalized = String(deadlineYmd).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return false;
  return getTaipeiTodayYmd() <= normalized;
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
      !MONEY_2DP_PATTERN.test(priceRaw) ||
      (qtyRaw !== '' && !MONEY_2DP_PATTERN.test(qtyRaw))
    ) {
      return res.status(400).send('Invalid shelf item input.');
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
          toTwoDecimalString(priceRaw),
          qtyRaw === '' ? null : toTwoDecimalString(qtyRaw)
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

  // --- 2. RECEIVED RFQs (SENT + INVITED + WITHIN TAIPEI DEADLINE) ---
  router.get('/rfqs', async (req, res) => {
    try {
      const todayTaipei = getTaipeiTodayYmd();
      const [rows] = await db.execute(
        `SELECT r.rfq_id, r.title, r.status,
                DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
                inv.invitation_id,
                req.title AS requirement_title,
                q.quotation_id,
                q.status AS quotation_status
         FROM rfq_invitations inv
         JOIN rfqs r ON r.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = r.requirement_id
         LEFT JOIN quotations q ON q.invitation_id = inv.invitation_id
         WHERE inv.provider_id = ?
           AND r.status = 'SENT'
           AND (r.response_deadline IS NULL OR r.response_deadline >= ?)
         ORDER BY r.rfq_id DESC`,
        [req.supplier.providerId, todayTaipei]
      );
      return res.render('supplier-rfqs', {
        supplier: req.supplier,
        todayTaipei,
        rfqs: rows.map(row => ({
          ...row,
          can_submit: isWithinTaipeiDeadline(row.response_deadline) && row.status === 'SENT'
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
                req.title AS requirement_title
         FROM rfq_invitations inv
         JOIN rfqs r ON r.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = r.requirement_id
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
        `SELECT quotation_id, status, notes
         FROM quotations
         WHERE invitation_id = ?
         LIMIT 1`,
        [rfq.invitation_id]
      );

      let existingLineMap = new Map();
      let quotation = existingQuotes[0] || null;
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
        isWithinTaipeiDeadline(rfq.response_deadline) &&
        (!quotation || quotation.status === 'DRAFT');

      return res.render('supplier-quotation-form', {
        supplier: req.supplier,
        rfq,
        quotation,
        editable,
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
    const action = String(req.body.action || 'draft').trim(); // 'draft' | 'submit'
    const notes = String(req.body.notes || '').trim();

    if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
      return res.status(400).send('Invalid RFQ ID.');
    }

    const toArr = v => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
    const itemIds = toArr(req.body.requirement_item_id).map(Number);
    const qtys = toArr(req.body.offered_quantity).map(s => String(s || '').trim());
    const prices = toArr(req.body.unit_price_twd).map(s => String(s || '').trim());
    const dates = toArr(req.body.proposed_delivery_date).map(s => String(s || '').trim());
    const itemNotes = toArr(req.body.item_note).map(s => String(s || '').trim());

    if (
      itemIds.length === 0 ||
      qtys.length !== itemIds.length ||
      prices.length !== itemIds.length
    ) {
      return res.status(400).send('Invalid quotation line items.');
    }

    for (let i = 0; i < itemIds.length; i++) {
      if (
        !Number.isSafeInteger(itemIds[i]) || itemIds[i] < 1 ||
        !MONEY_2DP_PATTERN.test(qtys[i]) || Number(qtys[i]) <= 0 ||
        !MONEY_2DP_PATTERN.test(prices[i]) || Number(prices[i]) <= 0
      ) {
        return res.status(400).send(`Invalid quantity or TWD unit price on line ${i + 1} (must be > 0, up to 2 decimals).`);
      }
    }

    let connection;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      // Lock RFQ row first and validate status, invitation ownership, and Asia/Taipei deadline
      const [rfqRows] = await connection.execute(
        `SELECT r.rfq_id, r.requirement_id, r.status,
                DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
                inv.invitation_id
         FROM rfqs r
         JOIN rfq_invitations inv
           ON inv.rfq_id = r.rfq_id AND inv.provider_id = ?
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
        return res.status(409).send(`Cannot prepare or submit quotation when RFQ status is ${rfq.status}.`);
      }

      if (!isWithinTaipeiDeadline(rfq.response_deadline)) {
        await connection.rollback();
        return res.status(409).send('RFQ deadline in Asia/Taipei has passed.');
      }

      // Validate all submitted requirement_item_ids belong to this RFQ's requirement
      const [validReqItems] = await connection.execute(
        `SELECT item_id FROM requirement_items WHERE requirement_id = ?`,
        [rfq.requirement_id]
      );
      const validItemSet = new Set(validReqItems.map(r => Number(r.item_id)));
      if (itemIds.some(id => !validItemSet.has(id))) {
        await connection.rollback();
        return res.status(400).send('Submitted item does not belong to this RFQ requirement.');
      }

      const [existingQuotes] = await connection.execute(
        `SELECT quotation_id, status
         FROM quotations
         WHERE invitation_id = ?
         FOR UPDATE`,
        [rfq.invitation_id]
      );

      let quotationId;
      const nextStatus = action === 'submit' ? 'SUBMITTED' : 'DRAFT';

      if (existingQuotes.length > 0) {
        quotationId = existingQuotes[0].quotation_id;
        if (existingQuotes[0].status !== 'DRAFT') {
          await connection.rollback();
          return res.status(409).send('Submitted quotation cannot be modified.');
        }
        await connection.execute(
          `UPDATE quotations
           SET notes = ?, status = ?
           WHERE quotation_id = ?`,
          [notes || null, nextStatus, quotationId]
        );
        await connection.execute(
          `DELETE FROM quotation_items WHERE quotation_id = ?`,
          [quotationId]
        );
      } else {
        const [ins] = await connection.execute(
          `INSERT INTO quotations (invitation_id, notes, status)
           VALUES (?, ?, ?)`,
          [rfq.invitation_id, notes || null, nextStatus]
        );
        quotationId = ins.insertId;
      }

      for (let i = 0; i < itemIds.length; i++) {
        const qty2 = toTwoDecimalString(qtys[i]);
        const price2 = toTwoDecimalString(prices[i]);
        const subtotal2 = (Math.round(Number(qty2) * Number(price2) * 100) / 100).toFixed(2);
        const delivDate = /^\d{4}-\d{2}-\d{2}$/.test(dates[i]) ? dates[i] : null;

        await connection.execute(
          `INSERT INTO quotation_items
            (quotation_id, requirement_item_id, offered_quantity, unit_price_twd, subtotal_twd, proposed_delivery_date, item_note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            quotationId,
            itemIds[i],
            qty2,
            price2,
            subtotal2,
            delivDate,
            itemNotes[i] || null
          ]
        );
      }

      await connection.commit();
      return res.redirect(303, `/supplier/rfqs/${rfqId}/quotation`);
    } catch (err) {
      if (connection) await connection.rollback();
      console.error('Save/submit supplier quotation error:', err.code || err.message);
      return res.status(500).send('Could not save or submit quotation.');
    } finally {
      if (connection) connection.release();
    }
  });

  return router;
}

module.exports = { createSupplierRouter };