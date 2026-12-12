const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TAIPEI_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

class RfqLifecycleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RfqLifecycleError';
    this.status = status;
  }
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function taipeiDateString(now = new Date()) {
  const parts = Object.fromEntries(
    TAIPEI_DATE_FORMATTER.formatToParts(now)
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isIssueDeadlineValid(deadline, now = new Date()) {
  return isValidCalendarDate(deadline) &&
    deadline > taipeiDateString(now);
}

function isSubmissionDeadlineOpen(deadline, now = new Date()) {
  return isValidCalendarDate(deadline) &&
    deadline >= taipeiDateString(now);
}

function canSetRequirementStatus(nextStatus, rfqStatuses) {
  return !(
    ['DRAFT', 'CANCELLED'].includes(nextStatus) &&
    rfqStatuses.some(status =>
      ['SENT', 'CLOSED', 'AWARDED'].includes(status)
    )
  );
}

function canUpdateRequirementHeader(rfqStatuses, current, proposed) {
  const headerLocked = rfqStatuses.some(status =>
    ['SENT', 'CLOSED', 'AWARDED'].includes(status)
  );
  return !headerLocked ||
    (current.title === proposed.title &&
      current.needed_by === proposed.needed_by);
}

function rfqDetailStatusFlags(status) {
  return {
    is_draft: status === 'DRAFT',
    is_sent: status === 'SENT',
    is_closed: status === 'CLOSED'
  };
}

function validRequirementItem(item, requirement) {
  const quantity = Number(item.required_qty);
  if (!Number.isSafeInteger(Number(item.line_no)) ||
      Number(item.line_no) < 1 ||
      typeof item.item_description !== 'string' ||
      !item.item_description.trim() ||
      item.item_description.length > 500 ||
      !Number.isFinite(quantity) || quantity <= 0 ||
      !item.matched_unit_id) {
    return false;
  }

  if (item.resource_id === null || item.resource_id === undefined) {
    return true;
  }

  return Boolean(item.matched_resource_id) &&
    String(item.resource_company_id) === String(requirement.company_id) &&
    String(item.resource_unit_id) === String(item.unit_id) &&
    String(item.resource_category_id) === String(requirement.category_id) &&
    Number(item.resource_active) === 1 &&
    Number(item.classification_active) === 1;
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
        console.error('RFQ lifecycle rollback error:',
          rollbackError.code || rollbackError.name);
      }
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
}

async function lockRfqContext(connection, rfqId, companyId) {
  const [references] = await connection.execute(
    `SELECT requirement_id
     FROM rfqs
     WHERE rfq_id = ? AND company_id = ?`,
    [rfqId, companyId]
  );
  if (references.length !== 1) {
    throw new RfqLifecycleError(404, 'RFQ not found.');
  }

  const [requirements] = await connection.execute(
    `SELECT req.requirement_id, req.status, req.category_id,
            p.company_id, p.status AS project_status
     FROM requirements req
     JOIN projects p ON p.project_id = req.project_id
     WHERE req.requirement_id = ? AND p.company_id = ?
     FOR UPDATE`,
    [references[0].requirement_id, companyId]
  );
  if (requirements.length !== 1 ||
      requirements[0].project_status !== 'ACTIVE') {
    throw new RfqLifecycleError(404, 'RFQ not found.');
  }

  const [rfqs] = await connection.execute(
    `SELECT rfq_id, requirement_id, status,
            DATE_FORMAT(response_deadline, '%Y-%m-%d') AS response_deadline
     FROM rfqs
     WHERE rfq_id = ? AND requirement_id = ? AND company_id = ?
     FOR UPDATE`,
    [rfqId, references[0].requirement_id, companyId]
  );
  if (rfqs.length !== 1) {
    throw new RfqLifecycleError(404, 'RFQ not found.');
  }

  return { requirement: requirements[0], rfq: rfqs[0] };
}

async function issueRfq(db, {
  rfqId,
  companyId,
  now,
  clock = () => now || new Date()
}) {
  return withTransaction(db, async connection => {
    const { requirement, rfq } =
      await lockRfqContext(connection, rfqId, companyId);

    if (rfq.status !== 'DRAFT') {
      throw new RfqLifecycleError(
        409, 'Only a draft RFQ can be issued.'
      );
    }
    if (requirement.status !== 'READY') {
      throw new RfqLifecycleError(
        422, 'The source requirement must be READY before issuing this RFQ.'
      );
    }
    if (!isIssueDeadlineValid(rfq.response_deadline, clock())) {
      throw new RfqLifecycleError(
        422,
        'The response deadline must be a valid date later than today in Asia/Taipei.'
      );
    }

    const [items] = await connection.execute(
      `SELECT ri.item_id, ri.line_no, ri.item_description,
              ri.required_qty, ri.unit_id, ri.resource_id,
              u.unit_id AS matched_unit_id,
              r.resource_id AS matched_resource_id,
              r.company_id AS resource_company_id,
              r.unit_id AS resource_unit_id,
              r.is_active AS resource_active,
              c.category_id AS resource_category_id,
              c.is_active AS classification_active
       FROM requirement_items ri
       LEFT JOIN units u ON u.unit_id = ri.unit_id
       LEFT JOIN resources r
         ON r.resource_id = ri.resource_id AND r.unit_id = ri.unit_id
       LEFT JOIN resource_classifications c
         ON c.classification_id = r.classification_id
        AND c.company_id = r.company_id
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no
       FOR UPDATE`,
      [requirement.requirement_id]
    );
    if (items.length === 0 ||
        items.some(item => !validRequirementItem(item, requirement))) {
      throw new RfqLifecycleError(
        422,
        'The source requirement must contain at least one valid item, and every item must be valid.'
      );
    }

    const [invitations] = await connection.execute(
      `SELECT invitation_id, provider_id
       FROM rfq_invitations
       WHERE rfq_id = ?
       ORDER BY invitation_id
       FOR UPDATE`,
      [rfqId]
    );
    if (invitations.length === 0) {
      throw new RfqLifecycleError(
        422, 'Invite at least one supplier before issuing this RFQ.'
      );
    }

    const providerIds = [...new Set(
      invitations.map(invitation => String(invitation.provider_id))
    )];
    const placeholders = providerIds.map(() => '?').join(', ');
    const [providers] = await connection.execute(
      `SELECT provider_id, company_id
       FROM providers
       WHERE provider_id IN (${placeholders})`,
      providerIds
    );
    const providerCompanies = new Map(
      providers.map(provider => [
        String(provider.provider_id),
        String(provider.company_id)
      ])
    );
    if (providerCompanies.size !== providerIds.length ||
        invitations.some(invitation =>
          providerCompanies.get(String(invitation.provider_id)) !==
            String(companyId)
        )) {
      throw new RfqLifecycleError(
        422,
        'Every invited supplier must belong to this contractor company.'
      );
    }

    if (!isIssueDeadlineValid(rfq.response_deadline, clock())) {
      throw new RfqLifecycleError(
        422,
        'The response deadline must be a valid date later than today in Asia/Taipei.'
      );
    }

    const [result] = await connection.execute(
      `UPDATE rfqs
       SET status = 'SENT'
       WHERE rfq_id = ? AND company_id = ? AND status = 'DRAFT'`,
      [rfqId, companyId]
    );
    if (result.affectedRows !== 1) {
      throw new RfqLifecycleError(
        409, 'This RFQ changed state; reload it and try again.'
      );
    }
  });
}

async function closeRfq(db, { rfqId, companyId }) {
  return withTransaction(db, async connection => {
    const { rfq } = await lockRfqContext(connection, rfqId, companyId);
    if (rfq.status !== 'SENT') {
      throw new RfqLifecycleError(
        409, 'Only a sent RFQ can be closed.'
      );
    }

    const [result] = await connection.execute(
      `UPDATE rfqs
       SET status = 'CLOSED'
       WHERE rfq_id = ? AND company_id = ? AND status = 'SENT'`,
      [rfqId, companyId]
    );
    if (result.affectedRows !== 1) {
      throw new RfqLifecycleError(
        409, 'This RFQ changed state; reload it and try again.'
      );
    }
  });
}

module.exports = {
  RfqLifecycleError,
  canUpdateRequirementHeader,
  canSetRequirementStatus,
  closeRfq,
  isIssueDeadlineValid,
  isSubmissionDeadlineOpen,
  isValidCalendarDate,
  issueRfq,
  rfqDetailStatusFlags,
  taipeiDateString
};
