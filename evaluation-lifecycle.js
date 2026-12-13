const {
  PROJECT_ROLE_CODES,
  findProjectRoleAssignment
} = require('./project-authorization');

const EVALUATION_TYPE = 'PROCUREMENT_INTERACTION';
const CRITERION_CODES = Object.freeze([
  'RESPONSIVENESS',
  'QUOTATION_QUALITY',
  'COMMUNICATION'
]);
const COMMENT_MAX_LENGTH = 2000;

class EvaluationLifecycleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'EvaluationLifecycleError';
    this.status = status;
  }
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function validateContractor(contractor) {
  if (!contractor ||
      !isPositiveSafeInteger(contractor.companyId) ||
      !isPositiveSafeInteger(contractor.membershipId) ||
      !isPositiveSafeInteger(contractor.userId)) {
    throw new EvaluationLifecycleError(
      403, 'An authenticated contractor is required.'
    );
  }
}

function normalizeScores(scores, evaluationType) {
  if (evaluationType !== EVALUATION_TYPE) {
    throw new EvaluationLifecycleError(400, 'Invalid evaluation type.');
  }
  if (!Array.isArray(scores) || scores.length !== CRITERION_CODES.length) {
    throw new EvaluationLifecycleError(
      400, 'All three procurement interaction criteria are required.'
    );
  }

  const scoreMap = new Map();
  for (const entry of scores) {
    if (!entry || !CRITERION_CODES.includes(entry.criterionCode) ||
        scoreMap.has(entry.criterionCode)) {
      throw new EvaluationLifecycleError(
        400, 'Invalid or duplicate evaluation criterion.'
      );
    }

    const rawScore = entry.score;
    const score = typeof rawScore === 'number'
      ? rawScore
      : typeof rawScore === 'string' && /^[1-5]$/.test(rawScore)
        ? Number(rawScore)
        : NaN;
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new EvaluationLifecycleError(
        400, 'Scores must be integers from 1 to 5.'
      );
    }
    scoreMap.set(entry.criterionCode, score);
  }

  if (CRITERION_CODES.some(code => !scoreMap.has(code))) {
    throw new EvaluationLifecycleError(
      400, 'All three procurement interaction criteria are required.'
    );
  }

  return CRITERION_CODES.map(criterionCode => ({
    criterionCode,
    score: scoreMap.get(criterionCode)
  }));
}

function normalizeComments(comments) {
  if (comments === undefined || comments === null) return null;
  if (typeof comments !== 'string') {
    throw new EvaluationLifecycleError(400, 'Invalid evaluation comments.');
  }
  const normalized = comments.trim();
  if (Array.from(normalized).length > COMMENT_MAX_LENGTH) {
    throw new EvaluationLifecycleError(
      400, `Comments must be no more than ${COMMENT_MAX_LENGTH} characters.`
    );
  }
  return normalized || null;
}

async function loadEligibleEngagement(
  connection,
  engagementId,
  companyId,
  { forUpdate = false } = {}
) {
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await connection.execute(
    `SELECT e.engagement_id, e.rfq_id, e.quotation_id,
            r.company_id, req.project_id, inv.provider_id,
            pr.provider_name, r.title AS rfq_title,
            req.title AS requirement_title
     FROM engagements e
     JOIN rfqs r ON r.rfq_id = e.rfq_id
     JOIN requirements req ON req.requirement_id = r.requirement_id
     JOIN projects p ON p.project_id = req.project_id
                    AND p.company_id = r.company_id
     JOIN quotations q ON q.quotation_id = e.quotation_id
     JOIN rfq_invitations inv
       ON inv.invitation_id = q.invitation_id
      AND inv.rfq_id = r.rfq_id
     JOIN providers pr
       ON pr.provider_id = inv.provider_id
      AND pr.company_id = r.company_id
     WHERE e.engagement_id = ?
       AND r.company_id = ?
       AND r.status = 'AWARDED'
       AND e.status = 'ACTIVE'
       AND p.status = 'ACTIVE'
     LIMIT 1${lockClause}`,
    [engagementId, Number(companyId)]
  );
  return rows[0] || null;
}

async function authorizeEvaluation(
  connection,
  engagement,
  contractor,
  { forUpdate = false } = {}
) {
  const assignment = await findProjectRoleAssignment(
    connection,
    contractor,
    Number(engagement.project_id),
    PROJECT_ROLE_CODES.PROJECT_MANAGER,
    { forUpdate }
  );
  if (!assignment) {
    throw new EvaluationLifecycleError(
      403, 'Only an active assigned Project Manager may evaluate this engagement.'
    );
  }
  return assignment;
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
        console.error('Evaluation lifecycle rollback error:',
          rollbackError.code || rollbackError.name);
      }
    }
    if (error && error.code === 'ER_DUP_ENTRY') {
      throw new EvaluationLifecycleError(
        409, 'This engagement already has a procurement interaction evaluation.'
      );
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
}

async function getEvaluationContext(db, { engagementId, contractor }) {
  if (!isPositiveSafeInteger(engagementId)) {
    throw new EvaluationLifecycleError(400, 'Invalid engagement ID.');
  }
  validateContractor(contractor);

  const engagement = await loadEligibleEngagement(
    db,
    Number(engagementId),
    contractor.companyId
  );
  if (!engagement) {
    throw new EvaluationLifecycleError(
      404, 'Eligible awarded engagement not found.'
    );
  }
  await authorizeEvaluation(db, engagement, contractor);
  return engagement;
}

async function createProcurementInteractionEvaluation(db, {
  engagementId,
  contractor,
  evaluationType,
  scores,
  comments
}) {
  if (!isPositiveSafeInteger(engagementId)) {
    throw new EvaluationLifecycleError(400, 'Invalid engagement ID.');
  }
  validateContractor(contractor);
  const normalizedScores = normalizeScores(scores, evaluationType);
  const normalizedComments = normalizeComments(comments);

  return withTransaction(db, async connection => {
    const engagement = await loadEligibleEngagement(
      connection,
      Number(engagementId),
      contractor.companyId,
      { forUpdate: true }
    );
    if (!engagement) {
      throw new EvaluationLifecycleError(
        404, 'Eligible awarded engagement not found.'
      );
    }

    const assignment = await authorizeEvaluation(
      connection,
      engagement,
      contractor,
      { forUpdate: true }
    );

    const [existing] = await connection.execute(
      `SELECT evaluation_id
       FROM evaluations
       WHERE engagement_id = ? AND evaluation_type = ?
       LIMIT 1 FOR UPDATE`,
      [engagement.engagement_id, EVALUATION_TYPE]
    );
    if (existing.length) {
      throw new EvaluationLifecycleError(
        409, 'This engagement already has a procurement interaction evaluation.'
      );
    }

    const placeholders = CRITERION_CODES.map(() => '?').join(', ');
    const [criteria] = await connection.execute(
      `SELECT criterion_id, criterion_code
       FROM evaluation_criteria
       WHERE evaluation_type = ?
         AND criterion_code IN (${placeholders})`,
      [EVALUATION_TYPE, ...CRITERION_CODES]
    );
    if (criteria.length !== CRITERION_CODES.length) {
      throw new Error(
        'Procurement interaction evaluation criteria are not configured.'
      );
    }

    const criteriaByCode = new Map(
      criteria.map(row => [row.criterion_code, row.criterion_id])
    );
    if (CRITERION_CODES.some(code => !criteriaByCode.has(code))) {
      throw new Error(
        'Procurement interaction evaluation criteria are not configured.'
      );
    }

    const [insert] = await connection.execute(
      `INSERT INTO evaluations
         (engagement_id, evaluation_type, evaluator_assignment_id, comments)
       VALUES (?, ?, ?, ?)`,
      [
        engagement.engagement_id,
        EVALUATION_TYPE,
        assignment.assignment_id,
        normalizedComments
      ]
    );
    if (!insert.insertId) {
      throw new Error('Could not persist procurement interaction evaluation.');
    }

    for (const score of normalizedScores) {
      await connection.execute(
        `INSERT INTO evaluation_scores
           (evaluation_id, evaluation_type, criterion_id, score)
         VALUES (?, ?, ?, ?)`,
        [
          insert.insertId,
          EVALUATION_TYPE,
          criteriaByCode.get(score.criterionCode),
          score.score
        ]
      );
    }

    return {
      evaluationId: insert.insertId,
      engagementId: engagement.engagement_id,
      rfqId: engagement.rfq_id,
      providerId: engagement.provider_id,
      evaluationType: EVALUATION_TYPE,
      comments: normalizedComments,
      scores: normalizedScores,
      overallRating: normalizedScores.reduce(
        (total, score) => total + score.score, 0
      ) / normalizedScores.length
    };
  });
}

async function readEngagementEvaluation(db, { engagementId, companyId }) {
  const [rows] = await db.execute(
    `SELECT ev.evaluation_id, ev.engagement_id, ev.evaluation_type,
            ev.evaluator_assignment_id,
            DATE_FORMAT(ev.evaluated_at, '%Y-%m-%d %H:%i:%s')
              AS evaluated_at,
            ev.comments,
            ROUND(AVG(es.score), 2) AS overall_rating,
            MAX(CASE WHEN ec.criterion_code = 'RESPONSIVENESS'
                THEN es.score END) AS responsiveness_score,
            MAX(CASE WHEN ec.criterion_code = 'QUOTATION_QUALITY'
                THEN es.score END) AS quotation_quality_score,
            MAX(CASE WHEN ec.criterion_code = 'COMMUNICATION'
                THEN es.score END) AS communication_score
     FROM evaluations ev
     JOIN engagements e ON e.engagement_id = ev.engagement_id
     JOIN rfqs r ON r.rfq_id = e.rfq_id
     JOIN quotations q ON q.quotation_id = e.quotation_id
     JOIN rfq_invitations inv
       ON inv.invitation_id = q.invitation_id
      AND inv.rfq_id = r.rfq_id
     JOIN providers pr
       ON pr.provider_id = inv.provider_id
      AND pr.company_id = r.company_id
     JOIN evaluation_scores es
       ON es.evaluation_id = ev.evaluation_id
      AND es.evaluation_type = ev.evaluation_type
     JOIN evaluation_criteria ec
       ON ec.criterion_id = es.criterion_id
      AND ec.evaluation_type = es.evaluation_type
     WHERE ev.engagement_id = ?
       AND ev.evaluation_type = ?
       AND r.company_id = ?
       AND r.status = 'AWARDED'
     GROUP BY ev.evaluation_id, ev.engagement_id, ev.evaluation_type,
              ev.evaluator_assignment_id, ev.evaluated_at, ev.comments
     LIMIT 1`,
    [engagementId, EVALUATION_TYPE, Number(companyId)]
  );
  return rows[0] || null;
}

async function listSupplierEvaluationHistory(db, { providerId, companyId }) {
  const [rows] = await db.execute(
    `SELECT ev.evaluation_id, ev.engagement_id, ev.evaluation_type,
            DATE_FORMAT(ev.evaluated_at, '%Y-%m-%d %H:%i:%s')
              AS evaluated_at,
            ev.comments,
            r.rfq_id, r.title AS rfq_title,
            req.title AS requirement_title, p.project_name,
            ROUND(AVG(es.score), 2) AS overall_rating,
            MAX(CASE WHEN ec.criterion_code = 'RESPONSIVENESS'
                THEN es.score END) AS responsiveness_score,
            MAX(CASE WHEN ec.criterion_code = 'QUOTATION_QUALITY'
                THEN es.score END) AS quotation_quality_score,
            MAX(CASE WHEN ec.criterion_code = 'COMMUNICATION'
                THEN es.score END) AS communication_score
     FROM providers pr
     JOIN rfq_invitations inv ON inv.provider_id = pr.provider_id
     JOIN rfqs r ON r.rfq_id = inv.rfq_id
                AND r.company_id = pr.company_id
     JOIN requirements req ON req.requirement_id = r.requirement_id
     JOIN projects p ON p.project_id = req.project_id
                    AND p.company_id = r.company_id
     JOIN quotations q ON q.invitation_id = inv.invitation_id
     JOIN engagements e ON e.quotation_id = q.quotation_id
                       AND e.rfq_id = r.rfq_id
     JOIN evaluations ev ON ev.engagement_id = e.engagement_id
                        AND ev.evaluation_type = ?
     JOIN evaluation_scores es
       ON es.evaluation_id = ev.evaluation_id
      AND es.evaluation_type = ev.evaluation_type
     JOIN evaluation_criteria ec
       ON ec.criterion_id = es.criterion_id
      AND ec.evaluation_type = es.evaluation_type
     WHERE pr.provider_id = ?
       AND pr.company_id = ?
       AND r.status = 'AWARDED'
     GROUP BY ev.evaluation_id, ev.engagement_id, ev.evaluation_type,
              ev.evaluated_at, ev.comments,
              r.rfq_id, r.title, req.title, p.project_name
     ORDER BY ev.evaluated_at DESC, ev.evaluation_id DESC`,
    [EVALUATION_TYPE, providerId, Number(companyId)]
  );
  return rows;
}

module.exports = {
  COMMENT_MAX_LENGTH,
  CRITERION_CODES,
  EVALUATION_TYPE,
  EvaluationLifecycleError,
  createProcurementInteractionEvaluation,
  getEvaluationContext,
  listSupplierEvaluationHistory,
  readEngagementEvaluation
};
