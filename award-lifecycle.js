const {
  buildRfqComparison
} = require('./quotation-comparison');
const {
  lockQuotationContext,
  QuotationLifecycleError
} = require('./quotation-lifecycle');
const {
  PROJECT_ROLE_CODES,
  findProjectRoleAssignment,
  hasProjectRole
} = require('./project-authorization');

class AwardLifecycleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AwardLifecycleError';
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
        console.error('Award lifecycle rollback error:',
          rollbackError.code || rollbackError.name);
      }
    }
    if (error && error.code === 'ER_DUP_ENTRY') {
      throw new AwardLifecycleError(
        409, 'This RFQ already has an active supplier award.'
      );
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
}

async function authorizeRfqAward(db, contractor, rfqId) {
  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return { status: 400 };
  }
  if (!contractor ||
      !Number.isSafeInteger(Number(contractor.companyId))) {
    return { status: 403 };
  }

  const [rfqs] = await db.execute(
    `SELECT p.project_id
     FROM rfqs r
     JOIN requirements req ON req.requirement_id = r.requirement_id
     JOIN projects p ON p.project_id = req.project_id
                    AND p.company_id = r.company_id
     WHERE r.rfq_id = ? AND r.company_id = ?
       AND p.status = 'ACTIVE'
     LIMIT 1`,
    [rfqId, Number(contractor.companyId)]
  );
  if (rfqs.length !== 1) return { status: 404 };

  const authorized = await hasProjectRole(
    db,
    contractor,
    rfqs[0].project_id,
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  );
  return authorized
    ? { status: 200, projectId: rfqs[0].project_id }
    : { status: 403 };
}

async function getLockedComparison(connection, context, rfqId, companyId) {
  const [rfqs] = await connection.execute(
    `SELECT r.rfq_id, r.requirement_id, r.title, r.status,
            DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
            req.title AS requirement_title,
            DATE_FORMAT(req.needed_by, '%Y-%m-%d') AS needed_by,
            p.project_id, p.project_name
     FROM rfqs r
     JOIN requirements req ON req.requirement_id = r.requirement_id
     JOIN projects p ON p.project_id = req.project_id
                    AND p.company_id = r.company_id
     WHERE r.rfq_id = ? AND r.company_id = ?
     LIMIT 1`,
    [rfqId, companyId]
  );
  if (rfqs.length !== 1 ||
      String(rfqs[0].rfq_id) !== String(context.rfq.rfq_id)) {
    throw new AwardLifecycleError(404, 'RFQ not found.');
  }

  const [requiredItems] = await connection.execute(
    `SELECT ri.item_id, ri.line_no, ri.item_description,
            ri.required_qty, u.unit_code
     FROM requirement_items ri
     JOIN units u ON u.unit_id = ri.unit_id
     WHERE ri.requirement_id = ?
     ORDER BY ri.line_no, ri.item_id
     FOR UPDATE`,
    [context.requirement.requirement_id]
  );
  const [quotationRows] = await connection.execute(
    `SELECT q.quotation_id, q.status, q.verification_status,
            q.total_amount_twd, pr.provider_name,
            qi.quotation_item_id, qi.requirement_item_id,
            qi.offered_quantity, qi.unit_price_twd, qi.subtotal_twd,
            DATE_FORMAT(qi.proposed_delivery_date, '%Y-%m-%d')
              AS proposed_delivery_date,
            qi.item_note
     FROM quotations q
     JOIN rfq_invitations inv ON inv.invitation_id = q.invitation_id
     JOIN rfqs r ON r.rfq_id = inv.rfq_id
     LEFT JOIN providers pr
       ON pr.provider_id = inv.provider_id
      AND pr.company_id = r.company_id
     LEFT JOIN quotation_items qi ON qi.quotation_id = q.quotation_id
     WHERE q.quotation_id = ? AND r.rfq_id = ? AND r.company_id = ?
     ORDER BY qi.requirement_item_id
     FOR UPDATE`,
    [context.quotation.quotation_id, rfqId, companyId]
  );

  return buildRfqComparison({
    rfq: rfqs[0],
    requiredItems,
    quotationRows
  });
}

async function awardQuotation(db, {
  rfqId,
  quotationId,
  contractor,
  confirmAward
}) {
  if (!Number.isSafeInteger(rfqId) || rfqId < 1 ||
      !Number.isSafeInteger(quotationId) || quotationId < 1) {
    throw new AwardLifecycleError(400, 'Invalid RFQ or quotation ID.');
  }
  if (confirmAward !== true) {
    throw new AwardLifecycleError(
      400, 'Confirm the single-supplier award before submitting.'
    );
  }
  if (
    !contractor ||
    !Number.isSafeInteger(Number(contractor.companyId)) ||
    !Number.isSafeInteger(Number(contractor.membershipId)) ||
    !Number.isSafeInteger(Number(contractor.userId))
  ) {
    throw new AwardLifecycleError(403, 'An authenticated contractor is required.');
  }

  return withTransaction(db, async connection => {
    let context;
    try {
      context = await lockQuotationContext(
        connection,
        quotationId,
        { companyId: contractor.companyId }
      );
    } catch (error) {
      if (error instanceof QuotationLifecycleError) {
        throw new AwardLifecycleError(error.status, error.message);
      }
      throw error;
    }

    const assignment = await findProjectRoleAssignment(
      connection,
      contractor,
      context.requirement.project_id,
      PROJECT_ROLE_CODES.PROJECT_MANAGER,
      { forUpdate: true }
    );
    if (!assignment) {
      throw new AwardLifecycleError(
        403, 'Only an assigned Project Manager may award this RFQ.'
      );
    }
    if (String(context.rfq.rfq_id) !== String(rfqId)) {
      throw new AwardLifecycleError(404, 'RFQ or quotation not found.');
    }
    if (context.rfq.status !== 'CLOSED') {
      throw new AwardLifecycleError(
        409, 'Only a CLOSED RFQ can be awarded.'
      );
    }
    if (
      context.quotation.status !== 'SUBMITTED' ||
      context.quotation.verification_status !== 'VERIFIED'
    ) {
      throw new AwardLifecycleError(
        409, 'Only submitted and verified quotations can be awarded.'
      );
    }

    const comparison = await getLockedComparison(
      connection,
      context,
      rfqId,
      contractor.companyId
    );
    const quote = comparison.quotations.find(
      candidate => candidate.quotationId === String(quotationId)
    );
    if (!quote) {
      throw new AwardLifecycleError(
        422, 'The quotation failed M4 consistency validation.'
      );
    }
    if (
      quote.coverageLabel !== 'Complete item coverage' ||
      quote.offersByItem.size !== comparison.requiredItemCount ||
      [...quote.offersByItem.values()].some(
        offer => offer.quantityStatus !== 'EXACT'
      )
    ) {
      throw new AwardLifecycleError(
        422,
        'An award requires exact quantities for every required item.'
      );
    }

    const [insert] = await connection.execute(
      `INSERT INTO engagements
         (rfq_id, quotation_id, awarded_by_assignment_id, status)
       VALUES (?, ?, ?, 'ACTIVE')`,
      [rfqId, quotationId, assignment.assignment_id]
    );
    if (!insert.insertId) {
      throw new AwardLifecycleError(
        409, 'The award could not be recorded.'
      );
    }

    const [update] = await connection.execute(
      `UPDATE rfqs
       SET status = 'AWARDED'
       WHERE rfq_id = ? AND company_id = ? AND status = 'CLOSED'`,
      [rfqId, contractor.companyId]
    );
    if (update.affectedRows !== 1) {
      throw new AwardLifecycleError(
        409, 'The RFQ changed state; reload it and try again.'
      );
    }

    return {
      engagementId: insert.insertId,
      rfqId,
      quotationId,
      providerId: context.invitation.provider_id,
      awardedByAssignmentId: assignment.assignment_id
    };
  });
}

async function readRfqAward(db, { rfqId, companyId }) {
  const [rows] = await db.execute(
    `SELECT e.engagement_id, e.rfq_id, e.quotation_id,
            e.awarded_by_assignment_id,
            DATE_FORMAT(e.awarded_at, '%Y-%m-%d %H:%i:%s') AS awarded_at,
            pr.provider_name
     FROM engagements e
     JOIN rfqs r ON r.rfq_id = e.rfq_id
     JOIN rfq_invitations inv
       ON inv.rfq_id = r.rfq_id
     JOIN quotations q
       ON q.quotation_id = e.quotation_id
      AND q.invitation_id = inv.invitation_id
     JOIN providers pr
       ON pr.provider_id = inv.provider_id
      AND pr.company_id = r.company_id
     WHERE e.rfq_id = ? AND r.company_id = ?
       AND e.status = 'ACTIVE'
     LIMIT 1`,
    [rfqId, companyId]
  );
  return rows[0] || null;
}

module.exports = {
  AwardLifecycleError,
  awardQuotation,
  authorizeRfqAward,
  readRfqAward
};
