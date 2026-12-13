const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AwardLifecycleError,
  awardQuotation,
  authorizeRfqAward
} = require('../award-lifecycle');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

const contractor = { companyId: 3, membershipId: 18, userId: 27 };

function makeDb(overrides = {}) {
  const state = {
    rfqId: 44,
    requirementId: 31,
    projectId: 22,
    companyId: 3,
    rfqStatus: 'CLOSED',
    quotationId: 12,
    invitationId: 55,
    providerId: 71,
    quotationStatus: 'SUBMITTED',
    verificationStatus: 'VERIFIED',
    awardedByAssignmentId: 91,
    assignedProjectRoles: [PROJECT_ROLE_CODES.PROJECT_MANAGER],
    assignedProjectId: 22,
    assignedCompanyId: 3,
    assignedMembershipId: 18,
    assignedUserId: 27,
    requiredItems: [
      {
        item_id: '100',
        line_no: 1,
        item_description: 'Concrete',
        required_qty: '10.000',
        unit_code: 'M3'
      },
      {
        item_id: '200',
        line_no: 2,
        item_description: 'Rebar',
        required_qty: '5.000',
        unit_code: 'TON'
      }
    ],
    quoteItems: [
      {
        quotation_item_id: '801',
        requirement_item_id: '100',
        offered_quantity: '10.000',
        unit_price_twd: '2.00',
        subtotal_twd: '20.00',
        proposed_delivery_date: null,
        item_note: null
      },
      {
        quotation_item_id: '802',
        requirement_item_id: '200',
        offered_quantity: '5.000',
        unit_price_twd: '4.00',
        subtotal_twd: '20.00',
        proposed_delivery_date: null,
        item_note: null
      }
    ],
    quotationTotal: '40.00',
    updateAffectedRows: 1,
    engagements: [],
    transaction: { began: 0, committed: 0, rolledBack: 0, released: 0 },
    ...overrides
  };
  const calls = [];
  let lockTail = Promise.resolve();

  function acquireRequirementLock(connection) {
    const previous = lockTail;
    let unlock;
    lockTail = new Promise(resolve => {
      unlock = resolve;
    });
    return previous.then(() => {
      connection.unlock = unlock;
      connection.snapshot = {
        rfqStatus: state.rfqStatus,
        engagements: [...state.engagements]
      };
    });
  }

  const db = {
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
            state.rfqStatus = connection.snapshot.rfqStatus;
            state.engagements = [...connection.snapshot.engagements];
          }
          state.transaction.rolledBack++;
          if (connection.unlock) connection.unlock();
        },
        release() {
          state.transaction.released++;
        },
        async execute(sql, params = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          calls.push({ sql: normalized, params });

          if (normalized.startsWith('SELECT inv.invitation_id, inv.rfq_id')) {
            if (Number(params[1]) !== state.companyId ||
                Number(params[0]) !== state.quotationId) {
              return [[]];
            }
            return [[{
              invitation_id: state.invitationId,
              rfq_id: state.rfqId,
              requirement_id: state.requirementId,
              company_id: state.companyId
            }]];
          }
          if (normalized.startsWith(
            'SELECT requirement_id, project_id, status FROM requirements'
          )) {
            await acquireRequirementLock(connection);
            return [[{
              requirement_id: state.requirementId,
              project_id: state.projectId,
              status: 'READY'
            }]];
          }
          if (normalized.startsWith(
            'SELECT rfq_id, requirement_id, company_id, status'
          )) {
            return [[{
              rfq_id: state.rfqId,
              requirement_id: state.requirementId,
              company_id: state.companyId,
              status: state.rfqStatus,
              response_deadline: '2026-04-01'
            }]];
          }
          if (normalized.startsWith(
            'SELECT invitation_id, rfq_id, provider_id'
          )) {
            return [[{
              invitation_id: state.invitationId,
              rfq_id: state.rfqId,
              provider_id: state.providerId
            }]];
          }
          if (normalized.startsWith(
            'SELECT quotation_id, invitation_id, status'
          )) {
            return [[{
              quotation_id: state.quotationId,
              invitation_id: state.invitationId,
              status: state.quotationStatus,
              verification_status: state.verificationStatus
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
            return [authorized
              ? [{ assignment_id: state.awardedByAssignmentId }]
              : []];
          }
          if (normalized.startsWith('SELECT r.rfq_id, r.requirement_id')) {
            return [[{
              rfq_id: state.rfqId,
              requirement_id: state.requirementId,
              title: 'Closed RFQ',
              status: state.rfqStatus,
              response_deadline: '2026-04-01',
              requirement_title: 'Structural materials',
              needed_by: '2026-04-10',
              project_id: state.projectId,
              project_name: 'North project'
            }]];
          }
          if (normalized.startsWith('SELECT ri.item_id')) {
            return [state.requiredItems];
          }
          if (normalized.startsWith('SELECT q.quotation_id, q.status')) {
            return [state.quoteItems.map(item => ({
              quotation_id: String(state.quotationId),
              status: state.quotationStatus,
              verification_status: state.verificationStatus,
              total_amount_twd: state.quotationTotal,
              provider_name: 'Supplier 71',
              ...item
            }))];
          }
          if (normalized.startsWith('INSERT INTO engagements')) {
            if (state.engagements.some(
              engagement => engagement.rfq_id === params[0]
            )) {
              const error = new Error('Duplicate active RFQ');
              error.code = 'ER_DUP_ENTRY';
              throw error;
            }
            const engagement = {
              engagement_id: state.engagements.length + 1000,
              rfq_id: params[0],
              quotation_id: params[1],
              awarded_by_assignment_id: params[2],
              status: 'ACTIVE'
            };
            state.engagements.push(engagement);
            connection.changed = true;
            return [{ insertId: engagement.engagement_id, affectedRows: 1 }];
          }
          if (normalized.startsWith("UPDATE rfqs SET status = 'AWARDED'")) {
            if (state.updateAffectedRows !== 1 ||
                state.rfqStatus !== 'CLOSED' ||
                Number(params[0]) !== state.rfqId ||
                Number(params[1]) !== state.companyId) {
              return [{ affectedRows: 0 }];
            }
            state.rfqStatus = 'AWARDED';
            connection.changed = true;
            return [{ affectedRows: 1 }];
          }
          assert.fail(`Unexpected SQL in award lifecycle test: ${normalized}`);
        }
      };
      return connection;
    },
    async execute(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: normalized, params });
      if (normalized.includes('FROM rfqs r')) {
        return [Number(params[1]) === state.companyId
          ? [{ project_id: state.projectId }]
          : []];
      }
      if (normalized.startsWith('SELECT p.project_id')) {
        const [projectId, companyId, membershipId, userId, ...roleCodes] =
          params;
        const roleCode = params[params.length - 1];
        const authorized =
          Number(projectId) === state.assignedProjectId &&
          Number(companyId) === state.assignedCompanyId &&
          Number(membershipId) === state.assignedMembershipId &&
          Number(userId) === state.assignedUserId &&
          roleCodes.includes(roleCode) &&
          state.assignedProjectRoles.includes(roleCode);
        return [authorized
          ? [{ project_id: state.projectId }]
          : []];
      }
      assert.fail(`Unexpected pool SQL in award lifecycle test: ${normalized}`);
    }
  };

  return { db, state, calls, acquireRequirementLock };
}

function award(db, options = {}) {
  return awardQuotation(db, {
    rfqId: 44,
    quotationId: 12,
    contractor,
    confirmAward: true,
    ...options
  });
}

test('awards one exact, complete verified quotation transactionally', async () => {
  const { db, state, calls } = makeDb();
  const result = await award(db);

  assert.deepEqual(result, {
    engagementId: 1000,
    rfqId: 44,
    quotationId: 12,
    providerId: 71,
    awardedByAssignmentId: 91
  });
  assert.equal(state.rfqStatus, 'AWARDED');
  assert.equal(state.engagements.length, 1);
  assert.equal(state.transaction.committed, 1);
  assert.equal(state.transaction.rolledBack, 0);
  assert.equal(state.transaction.released, 1);
  assert.ok(calls.some(call => call.sql.includes('FOR UPDATE')));
});

test('requires explicit confirmation before starting a transaction', async () => {
  const { db, state } = makeDb();
  await assert.rejects(award(db, { confirmAward: false }), {
    name: 'AwardLifecycleError',
    status: 400
  });
  assert.equal(state.transaction.began, 0);
});

test('denies non-PM and cross-project actors without writing', async () => {
  const { db, state } = makeDb({
    assignedProjectRoles: [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
  });
  await assert.rejects(award(db), error =>
    error instanceof AwardLifecycleError && error.status === 403
  );
  assert.equal(state.engagements.length, 0);
  assert.equal(state.rfqStatus, 'CLOSED');
  assert.equal(state.transaction.rolledBack, 1);
});

test('awards only CLOSED RFQs', async () => {
  const { db, state } = makeDb({ rfqStatus: 'SENT' });
  await assert.rejects(award(db), error =>
    error instanceof AwardLifecycleError && error.status === 409
  );
  assert.equal(state.engagements.length, 0);
  assert.equal(state.transaction.rolledBack, 1);
});

test('rejects a quotation that does not belong to the requested RFQ', async () => {
  const { db, state } = makeDb();
  await assert.rejects(award(db, { rfqId: 45 }), error =>
    error instanceof AwardLifecycleError && error.status === 404
  );
  assert.equal(state.engagements.length, 0);
  assert.equal(state.rfqStatus, 'CLOSED');
});

test('rejects quotations that are not submitted and verified', async t => {
  for (const [status, verificationStatus] of [
    ['DRAFT', 'UNVERIFIED'],
    ['SUBMITTED', 'PENDING_PM'],
    ['SUBMITTED', 'REJECTED']
  ]) {
    await t.test(`${status}/${verificationStatus}`, async () => {
      const { db, state } = makeDb({ quotationStatus: status, verificationStatus });
      await assert.rejects(award(db), error =>
        error instanceof AwardLifecycleError && error.status === 409
      );
      assert.equal(state.engagements.length, 0);
    });
  }
});

test('rejects partial, insufficient, and excess item coverage', async t => {
  await t.test('partial coverage', async () => {
    const { db, state } = makeDb({
      quoteItems: [makeDb().state.quoteItems[0]],
      quotationTotal: '20.00'
    });
    await assert.rejects(award(db), error =>
      error instanceof AwardLifecycleError && error.status === 422
    );
    assert.equal(state.engagements.length, 0);
  });

  for (const [name, quantity, subtotal, total] of [
    ['insufficient quantity', '9.000', '18.00', '38.00'],
    ['excess quantity', '11.000', '22.00', '42.00']
  ]) {
    await t.test(name, async () => {
      const { db, state } = makeDb();
      state.quoteItems[0].offered_quantity = quantity;
      state.quoteItems[0].subtotal_twd = subtotal;
      state.quotationTotal = total;
      await assert.rejects(award(db), error =>
        error instanceof AwardLifecycleError && error.status === 422
      );
      assert.equal(state.engagements.length, 0);
    });
  }
});

test('late proposed delivery remains a warning, not an award disqualifier', async () => {
  const { db, state } = makeDb();
  state.quoteItems[0].proposed_delivery_date = '2026-04-11';
  const result = await award(db);
  assert.equal(result.engagementId, 1000);
  assert.equal(state.rfqStatus, 'AWARDED');
});

test('rejects an itemized quotation that fails M4 total consistency validation', async () => {
  const { db, state } = makeDb({ quotationTotal: '41.00' });
  await assert.rejects(award(db), error =>
    error instanceof AwardLifecycleError && error.status === 422
  );
  assert.equal(state.engagements.length, 0);
  assert.equal(state.rfqStatus, 'CLOSED');
});

test('rolls back the engagement if the RFQ status transition fails', async () => {
  const { db, state } = makeDb({ updateAffectedRows: 0 });
  await assert.rejects(award(db), error =>
    error instanceof AwardLifecycleError && error.status === 409
  );
  assert.equal(state.engagements.length, 0);
  assert.equal(state.rfqStatus, 'CLOSED');
  assert.equal(state.transaction.committed, 0);
  assert.equal(state.transaction.rolledBack, 1);
});

test('serializes competing awards and permits only one winner', async () => {
  const { db, state } = makeDb();
  const results = await Promise.allSettled([award(db), award(db)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.equal(rejected.reason.status, 409);
  assert.equal(state.engagements.length, 1);
  assert.equal(state.rfqStatus, 'AWARDED');
});

test('rejects a repeated award after the first commit', async () => {
  const { db, state } = makeDb();
  await award(db);
  await assert.rejects(award(db), error =>
    error instanceof AwardLifecycleError && error.status === 409
  );
  assert.equal(state.engagements.length, 1);
  assert.equal(state.rfqStatus, 'AWARDED');
});

test('award route authorization requires an assigned PM in the owning project', async t => {
  await t.test('authorized PM', async () => {
    const { db } = makeDb();
    assert.deepEqual(
      await authorizeRfqAward(db, contractor, 44),
      { status: 200, projectId: 22 }
    );
  });

  await t.test('Procurement Officer is not enough', async () => {
    const { db } = makeDb({
      assignedProjectRoles: [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
    });
    assert.deepEqual(await authorizeRfqAward(db, contractor, 44), {
      status: 403
    });
  });

  await t.test('PM assignment to another project is denied', async () => {
    const { db } = makeDb({ assignedProjectId: 99 });
    assert.deepEqual(await authorizeRfqAward(db, contractor, 44), {
      status: 403
    });
  });

  await t.test('foreign company cannot resolve RFQ', async () => {
    const { db } = makeDb();
    assert.deepEqual(
      await authorizeRfqAward(db, { ...contractor, companyId: 99 }, 44),
      { status: 404 }
    );
  });
});
