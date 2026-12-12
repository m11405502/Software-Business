const {
  isSubmissionDeadlineOpen,
  isValidCalendarDate
} = require('./rfq-lifecycle');
const {
  DECIMAL_COLUMNS,
  calculateSubtotalCents,
  formatMoney,
  formatStoredMoney,
  maximumScaledValue,
  parseOfferedQuantity,
  parseUnitPrice
} = require('./quotation-domain');
const {
  PROJECT_ROLE_CODES,
  hasProjectRole
} = require('./project-authorization');

class QuotationLifecycleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'QuotationLifecycleError';
    this.status = status;
  }
}

async function withTransaction(db, action) {
  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const result = await action(connection);
    await connection.commit();
    transactionStarted = false;
    return result;
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Quotation lifecycle rollback error:',
          rollbackError.code || rollbackError.name);
      }
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
}

async function lockQuotationContext(connection, quotationId, { companyId } = {}) {
  const companyFilter = companyId === undefined ? '' : ' AND r.company_id = ?';
  const discoveryParams = companyId === undefined
    ? [quotationId]
    : [quotationId, companyId];
  const [references] = await connection.execute(
    `SELECT inv.invitation_id, inv.rfq_id, r.requirement_id, r.company_id
     FROM quotations q
     JOIN rfq_invitations inv ON inv.invitation_id = q.invitation_id
     JOIN rfqs r ON r.rfq_id = inv.rfq_id
     WHERE q.quotation_id = ?${companyFilter}`,
    discoveryParams
  );
  if (references.length !== 1) {
    throw new QuotationLifecycleError(404, 'Quotation not found.');
  }

  const reference = references[0];
  const [requirements] = await connection.execute(
    `SELECT requirement_id, project_id, status
     FROM requirements
     WHERE requirement_id = ?
     FOR UPDATE`,
    [reference.requirement_id]
  );
  if (requirements.length !== 1) {
    throw new QuotationLifecycleError(404, 'Quotation not found.');
  }

  const [rfqs] = await connection.execute(
    `SELECT rfq_id, requirement_id, company_id, status,
            DATE_FORMAT(response_deadline, '%Y-%m-%d') AS response_deadline
     FROM rfqs
     WHERE rfq_id = ? AND requirement_id = ?
     FOR UPDATE`,
    [reference.rfq_id, reference.requirement_id]
  );
  if (
    rfqs.length !== 1 ||
    String(rfqs[0].company_id) !== String(reference.company_id) ||
    (companyId !== undefined &&
      String(rfqs[0].company_id) !== String(companyId))
  ) {
    throw new QuotationLifecycleError(404, 'Quotation not found.');
  }

  const [invitations] = await connection.execute(
    `SELECT invitation_id, rfq_id, provider_id
     FROM rfq_invitations
     WHERE invitation_id = ? AND rfq_id = ?
     FOR UPDATE`,
    [reference.invitation_id, reference.rfq_id]
  );
  if (invitations.length !== 1) {
    throw new QuotationLifecycleError(404, 'Quotation not found.');
  }

  const [quotations] = await connection.execute(
    `SELECT quotation_id, invitation_id, status, verification_status
     FROM quotations
     WHERE quotation_id = ? AND invitation_id = ?
     FOR UPDATE`,
    [quotationId, reference.invitation_id]
  );
  if (quotations.length !== 1) {
    throw new QuotationLifecycleError(404, 'Quotation not found.');
  }

  return {
    requirement: requirements[0],
    rfq: rfqs[0],
    invitation: invitations[0],
    quotation: quotations[0]
  };
}

async function submitQuotation(db, {
  quotationId,
  authenticatedProviderId,
  clock = () => new Date()
}) {
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    throw new QuotationLifecycleError(400, 'Invalid quotation ID.');
  }
  if (!Number.isSafeInteger(authenticatedProviderId) ||
      authenticatedProviderId < 1) {
    throw new QuotationLifecycleError(
      403, 'An authenticated invited supplier is required.'
    );
  }

  return withTransaction(db, async connection => {
    const context = await lockQuotationContext(connection, quotationId);
    const { requirement, rfq, invitation, quotation } = context;

    if (String(invitation.provider_id) !== String(authenticatedProviderId)) {
      throw new QuotationLifecycleError(
        403, 'This invitation belongs to another supplier.'
      );
    }

    const [providers] = await connection.execute(
      `SELECT company_id
       FROM providers
       WHERE provider_id = ?`,
      [authenticatedProviderId]
    );
    if (
      providers.length !== 1 ||
      String(providers[0].company_id) !== String(rfq.company_id)
    ) {
      throw new QuotationLifecycleError(
        403, 'The supplier is not eligible for this RFQ.'
      );
    }
    if (requirement.status !== 'READY') {
      throw new QuotationLifecycleError(
        409, 'The source requirement is no longer ready for quotation.'
      );
    }
    if (rfq.status !== 'SENT') {
      throw new QuotationLifecycleError(
        409, 'Only SENT RFQs accept supplier quotations.'
      );
    }
    if (
      quotation.status !== 'DRAFT' ||
      quotation.verification_status !== 'UNVERIFIED'
    ) {
      throw new QuotationLifecycleError(
        409, 'Only an unsubmitted DRAFT quotation can be submitted.'
      );
    }

    const [requirementItems] = await connection.execute(
      `SELECT item_id
       FROM requirement_items
       WHERE requirement_id = ?
       ORDER BY item_id`,
      [requirement.requirement_id]
    );
    const allowedItemIds = new Set(
      requirementItems.map(item => Number(item.item_id))
    );
    if (allowedItemIds.size === 0) {
      throw new QuotationLifecycleError(
        422, 'The RFQ has no valid requirement items.'
      );
    }

    const [items] = await connection.execute(
      `SELECT quotation_item_id, requirement_item_id, offered_quantity,
              unit_price_twd, subtotal_twd,
              DATE_FORMAT(proposed_delivery_date, '%Y-%m-%d') AS proposed_delivery_date,
              item_note
       FROM quotation_items
       WHERE quotation_id = ?
       ORDER BY requirement_item_id
       FOR UPDATE`,
      [quotationId]
    );
    if (items.length === 0) {
      throw new QuotationLifecycleError(
        422, 'A quotation must contain at least one valid line item.'
      );
    }

    const seenItemIds = new Set();
    let totalCents = 0n;
    const recalculatedItems = [];
    for (const item of items) {
      const itemId = Number(item.requirement_item_id);
      if (
        !Number.isSafeInteger(itemId) ||
        !allowedItemIds.has(itemId) ||
        seenItemIds.has(itemId)
      ) {
        throw new QuotationLifecycleError(
          422, 'A quotation line references an invalid or duplicate RFQ item.'
        );
      }
      seenItemIds.add(itemId);

      const quantity = parseOfferedQuantity(
        String(item.offered_quantity),
        String(item.offered_quantity)
      );
      const price = parseUnitPrice(String(item.unit_price_twd));
      if (!quantity || !price) {
        throw new QuotationLifecycleError(
          422, 'A quotation line contains an invalid quantity or TWD unit price.'
        );
      }
      if (
        item.proposed_delivery_date &&
        !isValidCalendarDate(item.proposed_delivery_date)
      ) {
        throw new QuotationLifecycleError(
          422, 'A quotation line contains an invalid proposed delivery date.'
        );
      }
      if (item.item_note !== null && String(item.item_note).length > 300) {
        throw new QuotationLifecycleError(
          422, 'A quotation line contains an invalid item note.'
        );
      }

      const subtotalCents = calculateSubtotalCents(
        quantity.milliUnits,
        price.cents
      );
      if (subtotalCents === null) {
        throw new QuotationLifecycleError(
          422, 'A quotation line subtotal exceeds the database limit.'
        );
      }
      totalCents += subtotalCents;
      if (totalCents > maximumScaledValue(DECIMAL_COLUMNS.quotationTotal, 2)) {
        throw new QuotationLifecycleError(
          422, 'The quotation total exceeds the database limit.'
        );
      }

      recalculatedItems.push({
        itemId: Number(item.quotation_item_id),
        subtotalCents,
        storedSubtotal: item.subtotal_twd
      });
    }

    const totalAmountTwd = formatMoney(totalCents);
    for (const item of recalculatedItems) {
      if (formatStoredMoney(item.storedSubtotal) !==
          formatMoney(item.subtotalCents)) {
        const [result] = await connection.execute(
          `UPDATE quotation_items
           SET subtotal_twd = ?
           WHERE quotation_item_id = ? AND quotation_id = ?`,
          [formatMoney(item.subtotalCents), item.itemId, quotationId]
        );
        if (result.affectedRows !== 1) {
          throw new QuotationLifecycleError(
            409, 'Quotation lines changed during submission.'
          );
        }
      }
    }

    if (!isSubmissionDeadlineOpen(rfq.response_deadline, clock())) {
      throw new QuotationLifecycleError(
        422, 'The RFQ response deadline has expired in Asia/Taipei.'
      );
    }

    const [result] = await connection.execute(
      `UPDATE quotations
       SET status = 'SUBMITTED',
           verification_status = 'PENDING_PM',
           submitted_at = CURRENT_TIMESTAMP,
           verified_at = NULL,
           total_amount_twd = ?
       WHERE quotation_id = ? AND invitation_id = ?
         AND status = 'DRAFT' AND verification_status = 'UNVERIFIED'`,
      [totalAmountTwd, quotationId, invitation.invitation_id]
    );
    if (result.affectedRows !== 1) {
      throw new QuotationLifecycleError(
        409, 'The quotation changed state; reload it and try again.'
      );
    }

    return {
      quotationId,
      rfqId: rfq.rfq_id,
      totalAmountTwd,
      coverageStatus: seenItemIds.size === allowedItemIds.size
        ? 'COMPLETE'
        : 'PARTIAL',
      completeCoverage: seenItemIds.size === allowedItemIds.size
    };
  });
}

async function verifyQuotation(db, {
  quotationId,
  contractor,
  decision,
  note = ''
}) {
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    throw new QuotationLifecycleError(400, 'Invalid quotation ID.');
  }
  if (
    !contractor ||
    !Number.isSafeInteger(Number(contractor.companyId)) ||
    !Number.isSafeInteger(Number(contractor.membershipId)) ||
    !Number.isSafeInteger(Number(contractor.userId))
  ) {
    throw new QuotationLifecycleError(403, 'An authenticated contractor is required.');
  }
  if (!['VERIFIED', 'REJECTED'].includes(decision)) {
    throw new QuotationLifecycleError(
      400, 'Decision must be VERIFIED or REJECTED.'
    );
  }
  if (typeof note !== 'string' || note.length > 500) {
    throw new QuotationLifecycleError(400, 'Verification note is too long.');
  }
  if (decision === 'REJECTED' && !note.trim()) {
    throw new QuotationLifecycleError(
      400, 'Please provide a reason when rejecting a quotation.'
    );
  }

  return withTransaction(db, async connection => {
    const context = await lockQuotationContext(
      connection,
      quotationId,
      { companyId: contractor && contractor.companyId }
    );
    const authorized = await hasProjectRole(
      connection,
      contractor,
      context.requirement.project_id,
      PROJECT_ROLE_CODES.PROJECT_MANAGER,
      { forUpdate: true }
    );
    if (!authorized) {
      throw new QuotationLifecycleError(
        403, 'Only an assigned Project Manager may verify quotations.'
      );
    }

    if (
      context.quotation.status !== 'SUBMITTED' ||
      context.quotation.verification_status !== 'PENDING_PM'
    ) {
      throw new QuotationLifecycleError(
        409, 'Only PENDING_PM quotations can be verified or rejected.'
      );
    }

    const [result] = await connection.execute(
      `UPDATE quotations
       SET verification_status = ?,
           verified_note = ?,
           verified_at = CURRENT_TIMESTAMP
       WHERE quotation_id = ?
         AND status = 'SUBMITTED'
         AND verification_status = 'PENDING_PM'`,
      [decision, note.trim() || null, quotationId]
    );
    if (result.affectedRows !== 1) {
      throw new QuotationLifecycleError(
        409, 'The quotation changed state; reload it and try again.'
      );
    }
    return { quotationId, verificationStatus: decision };
  });
}

module.exports = {
  QuotationLifecycleError,
  lockQuotationContext,
  submitQuotation,
  verifyQuotation
};
