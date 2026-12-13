const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProcurementInteractionEvaluation,
  EvaluationLifecycleError,
  EVALUATION_TYPE
} = require('../evaluation-lifecycle');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

const contractor = { companyId: 3, membershipId: 18, userId: 27 };
const validScores = [
  { criterionCode: 'RESPONSIVENESS', score: '4' },
  { criterionCode: 'QUOTATION_QUALITY', score: '5' },
  { criterionCode: 'COMMUNICATION', score: '3' }
];

function makeDb(overrides = {}) {
  const state = {
    engagementId: 1000,
    rfqId: 44,
    quotationId: 12,
    projectId: 22,
    companyId: 3,
    providerId: 71,
    engagementStatus: 'ACTIVE',
    rfqStatus: 'AWARDED',
    projectStatus: 'ACTIVE',
    assignedProjectId: 22,
    assignedCompanyId: 3,
    assignedMembershipId: 18,
    assignedUserId: 27,
    assignedProjectRoles: [PROJECT_ROLE_CODES.PROJECT_MANAGER],
    criteria: [
      { criterion_id: 1, criterion_code: 'RESPONSIVENESS' },
      { criterion_id: 2, criterion_code: 'QUOTATION_QUALITY' },
      { criterion_id: 3, criterion_code: 'COMMUNICATION' }
    ],
    evaluation: null,
    scores: [],
    failScoreAt: null,
    transaction: { began: 0, committed: 0, rolledBack: 0, released: 0 },
    ...overrides
  };
  let lockTail = Promise.resolve();

  async function lock(connection) {
    const previous = lockTail;
    let unlock;
    lockTail = new Promise(resolve => {
      unlock = resolve;
    });
    await previous;
    connection.unlock = unlock;
    connection.snapshot = {
      evaluation: state.evaluation && { ...state.evaluation },
      scores: [...state.scores]
    };
  }

  const db = {
    state,
    async getConnection() {
      const connection = {
        async beginTransaction() {
          state.transaction.began++;
        },
        async commit() {
          state.transaction.committed++;
          if (connection.unlock) connection.unlock();
        },
        async rollback() {
          if (connection.changed && connection.snapshot) {
            state.evaluation = connection.snapshot.evaluation;
            state.scores = [...connection.snapshot.scores];
          }
          state.transaction.rolledBack++;
          if (connection.unlock) connection.unlock();
        },
        release() {
          state.transaction.released++;
        },
        async execute(sql, params = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim();

          if (normalized.startsWith('SELECT e.engagement_id')) {
            if (normalized.endsWith('FOR UPDATE')) await lock(connection);
            if (
              Number(params[0]) !== state.engagementId ||
              Number(params[1]) !== state.companyId ||
              state.engagementStatus !== 'ACTIVE' ||
              state.rfqStatus !== 'AWARDED' ||
              state.projectStatus !== 'ACTIVE'
            ) {
              return [[]];
            }
            return [[{
              engagement_id: state.engagementId,
              rfq_id: state.rfqId,
              quotation_id: state.quotationId,
              company_id: state.companyId,
              project_id: state.projectId,
              provider_id: state.providerId,
              provider_name: 'Supplier 71',
              rfq_title: 'RFQ 44',
              requirement_title: 'Concrete'
            }]];
          }

          if (normalized.startsWith('SELECT pa.assignment_id')) {
            const [projectId, companyId, membershipId, userId, roleCode] =
              params;
            const authorized =
              Number(projectId) === state.assignedProjectId &&
              Number(companyId) === state.assignedCompanyId &&
              Number(membershipId) === state.assignedMembershipId &&
              Number(userId) === state.assignedUserId &&
              state.assignedProjectRoles.includes(roleCode);
            return [authorized ? [{ assignment_id: 91 }] : []];
          }

          if (normalized.startsWith('SELECT evaluation_id FROM evaluations')) {
            return [state.evaluation ? [{
              evaluation_id: state.evaluation.evaluation_id
            }] : []];
          }

          if (normalized.startsWith('SELECT criterion_id, criterion_code')) {
            const codes = params.slice(1);
            return [state.criteria.filter(row => codes.includes(row.criterion_code))];
          }

          if (normalized.startsWith('INSERT INTO evaluations')) {
            if (state.evaluation) {
              const error = new Error('Duplicate evaluation');
              error.code = 'ER_DUP_ENTRY';
              throw error;
            }
            const evaluation = {
              evaluation_id: 3001,
              engagement_id: params[0],
              evaluation_type: params[1],
              evaluator_assignment_id: params[2],
              comments: params[3]
            };
            state.evaluation = evaluation;
            connection.changed = true;
            return [{ insertId: evaluation.evaluation_id }];
          }

          if (normalized.startsWith('INSERT INTO evaluation_scores')) {
            if (connection.failScoreAt === undefined) {
              connection.failScoreAt = 0;
            }
            connection.failScoreAt++;
            if (connection.failScoreAt === state.failScoreAt) {
              throw new Error('Injected score insert failure');
            }
            state.scores.push({
              evaluation_id: params[0],
              evaluation_type: params[1],
              criterion_id: params[2],
              score: params[3]
            });
            connection.changed = true;
            return [{ affectedRows: 1 }];
          }

          assert.fail(`Unexpected SQL in evaluation test: ${normalized}`);
        }
      };
      return connection;
    }
  };
  return db;
}

function evaluate(db, options = {}) {
  return createProcurementInteractionEvaluation(db, {
    engagementId: 1000,
    contractor,
    evaluationType: EVALUATION_TYPE,
    scores: validScores,
    comments: '  Clear quotation follow-up.  ',
    ...options
  });
}

test('creates a typed evaluation with exact criteria and a calculated mean', async () => {
  const db = makeDb();
  const result = await evaluate(db);

  assert.equal(result.evaluationType, EVALUATION_TYPE);
  assert.equal(result.overallRating, 4);
  assert.equal(result.comments, 'Clear quotation follow-up.');
  assert.equal(db.state.evaluation.evaluator_assignment_id, 91);
  assert.equal(db.state.scores.length, 3);
  assert.ok(db.state.scores.every(
    score => score.evaluation_type === EVALUATION_TYPE
  ));
  assert.equal(db.state.transaction.committed, 1);
  assert.equal(db.state.transaction.rolledBack, 0);
});

test('rejects invalid evaluation type and criterion coverage before starting a transaction', async t => {
  await t.test('wrong evaluation type', async () => {
    const db = makeDb();
    await assert.rejects(evaluate(db, {
      evaluationType: 'POST_COMPLETION'
    }), error =>
      error instanceof EvaluationLifecycleError && error.status === 400
    );
    assert.equal(db.state.transaction.began, 0);
  });

  for (const [name, scores] of [
    ['missing criterion', validScores.slice(1)],
    ['duplicate criterion', [
      ...validScores.slice(0, 2),
      { criterionCode: 'RESPONSIVENESS', score: 3 }
    ]],
    ['unknown criterion', [
      ...validScores.slice(0, 2),
      { criterionCode: 'PRICE', score: 3 }
    ]]
  ]) {
    await t.test(name, async () => {
      const db = makeDb();
      await assert.rejects(evaluate(db, { scores }), error =>
        error instanceof EvaluationLifecycleError && error.status === 400
      );
      assert.equal(db.state.transaction.began, 0);
    });
  }
});

test('rejects scores outside the integer 1-to-5 range', async t => {
  for (const score of ['0', '6', '2.5', 'not-a-score', 2.5]) {
    await t.test(String(score), async () => {
      const db = makeDb();
      const scores = validScores.map((entry, index) =>
        index === 0 ? { ...entry, score } : entry
      );
      await assert.rejects(evaluate(db, { scores }), error =>
        error instanceof EvaluationLifecycleError && error.status === 400
      );
      assert.equal(db.state.transaction.began, 0);
    });
  }
});

test('validates comment type and 2,000-character limit', async t => {
  for (const comments of [12, 'x'.repeat(2001)]) {
    await t.test(typeof comments === 'string' ? 'too long' : 'wrong type',
      async () => {
        const db = makeDb();
        await assert.rejects(evaluate(db, { comments }), error =>
          error instanceof EvaluationLifecycleError && error.status === 400
        );
        assert.equal(db.state.transaction.began, 0);
      });
  }
});

test('requires a valid active awarded engagement in the authenticated company', async t => {
  for (const overrides of [
    { engagementStatus: 'CANCELLED' },
    { rfqStatus: 'CLOSED' },
    { companyId: 99 }
  ]) {
    await t.test(JSON.stringify(overrides), async () => {
      const db = makeDb(overrides);
      await assert.rejects(evaluate(db), error =>
        error instanceof EvaluationLifecycleError && error.status === 404
      );
      assert.equal(db.state.evaluation, null);
    });
  }
});

test('requires an active PM assignment for the engagement project', async t => {
  for (const overrides of [
    { assignedProjectRoles: [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER] },
    { assignedProjectId: 99 }
  ]) {
    await t.test(JSON.stringify(overrides), async () => {
      const db = makeDb(overrides);
      await assert.rejects(evaluate(db), error =>
        error instanceof EvaluationLifecycleError && error.status === 403
      );
      assert.equal(db.state.evaluation, null);
      assert.equal(db.state.transaction.rolledBack, 1);
    });
  }
});

test('rejects evaluations when the engagement project is inactive', async () => {
  const db = makeDb({ projectStatus: 'INACTIVE' });
  await assert.rejects(evaluate(db), error =>
    error instanceof EvaluationLifecycleError && error.status === 404
  );
  assert.equal(db.state.evaluation, null);
});

test('rejects duplicate and concurrent evaluations for one engagement', async () => {
  const db = makeDb();
  const results = await Promise.allSettled([evaluate(db), evaluate(db)]);

  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const rejection = results.find(result => result.status === 'rejected');
  assert.ok(rejection.reason instanceof EvaluationLifecycleError);
  assert.equal(rejection.reason.status, 409);
  assert.equal(db.state.scores.length, 3);
  assert.equal(db.state.transaction.committed, 1);
});

test('rolls back the evaluation header and partial scores on insert failure', async () => {
  const db = makeDb({ failScoreAt: 2 });
  await assert.rejects(evaluate(db), /Injected score insert failure/);

  assert.equal(db.state.evaluation, null);
  assert.deepEqual(db.state.scores, []);
  assert.equal(db.state.transaction.committed, 0);
  assert.equal(db.state.transaction.rolledBack, 1);
  assert.equal(db.state.transaction.released, 1);
});
