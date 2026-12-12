const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
} = require('../rfq-lifecycle');
const { createContractorAuth } = require('../contractor-auth');

const fixedNow = new Date('2026-03-10T03:59:59.000Z');

function makeDb(overrides = {}) {
  const state = {
    rfqId: 12,
    companyId: 3,
    requirementId: 7,
    requirementStatus: 'READY',
    categoryId: 4,
    projectStatus: 'ACTIVE',
    rfqStatus: 'DRAFT',
    deadline: '2026-03-11',
    items: [{
      item_id: 1,
      line_no: 1,
      item_description: 'Cement',
      required_qty: '2.000',
      unit_id: 1,
      resource_id: null,
      matched_unit_id: 1
    }],
    invitations: [{
      invitation_id: 31,
      provider_id: 51,
      invited_at: '2026-03-09 12:00:00'
    }],
    providers: [{ provider_id: 51, company_id: 3 }],
    affectedRowsOverride: undefined,
    ...overrides
  };
  const calls = [];
  const transaction = { began: 0, committed: 0, rolledBack: 0, released: 0 };
  const connection = {
    async beginTransaction() {
      transaction.began++;
    },
    async commit() {
      transaction.committed++;
    },
    async rollback() {
      transaction.rolledBack++;
    },
    release() {
      transaction.released++;
    },
    async execute(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: normalized, params });

      if (normalized.startsWith('SELECT requirement_id FROM rfqs')) {
        return [state.rfqId && state.companyId === params[1]
          ? [{ requirement_id: state.requirementId }]
          : []];
      }
      if (normalized.includes('FROM requirements req')) {
        return state.requirementStatus
          ? [[{
            requirement_id: state.requirementId,
            status: state.requirementStatus,
            category_id: state.categoryId,
            company_id: state.companyId,
            project_status: state.projectStatus
          }]]
          : [[]];
      }
      if (normalized.startsWith('SELECT rfq_id, requirement_id, status')) {
        return state.rfqStatus
          ? [[{
            rfq_id: state.rfqId,
            requirement_id: state.requirementId,
            status: state.rfqStatus,
            response_deadline: state.deadline
          }]]
          : [[]];
      }
      if (normalized.includes('FROM requirement_items ri')) {
        return [state.items];
      }
      if (normalized.startsWith('SELECT invitation_id, provider_id')) {
        return [state.invitations];
      }
      if (normalized.startsWith('SELECT provider_id, company_id')) {
        const requestedIds = params.map(String);
        return [state.providers.filter(provider =>
          requestedIds.includes(String(provider.provider_id))
        )];
      }
      if (normalized.startsWith('UPDATE rfqs')) {
        if (state.affectedRowsOverride !== undefined) {
          return [{ affectedRows: state.affectedRowsOverride }];
        }
        const [rfqId, companyId] = params;
        const nextStatus = normalized.includes("SET status = 'SENT'")
          ? 'SENT' : 'CLOSED';
        const expectedStatus = nextStatus === 'SENT' ? 'DRAFT' : 'SENT';
        if (state.rfqId === rfqId && state.companyId === companyId &&
            state.rfqStatus === expectedStatus) {
          state.rfqStatus = nextStatus;
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 0 }];
      }
      assert.fail(`Unexpected SQL in RFQ lifecycle test: ${normalized}`);
    }
  };
  return {
    db: { getConnection: async () => connection },
    state,
    calls,
    transaction
  };
}

async function assertLifecycleFailure(setup, action, status) {
  const { db, state, transaction } = makeDb(setup);
  await assert.rejects(action(db), error => {
    assert.ok(error instanceof RfqLifecycleError);
    assert.equal(error.status, status);
    return true;
  });
  assert.equal(transaction.committed, 0);
  assert.equal(transaction.rolledBack, 1);
  assert.equal(transaction.released, 1);
  return state;
}

test('issues a ready RFQ transactionally without changing invitation metadata', async () => {
  const { db, state, calls, transaction } = makeDb();
  await issueRfq(db, {
    rfqId: 12,
    companyId: 3,
    now: fixedNow
  });

  assert.equal(state.rfqStatus, 'SENT');
  assert.equal(transaction.began, 1);
  assert.equal(transaction.committed, 1);
  assert.equal(transaction.rolledBack, 0);
  assert.equal(transaction.released, 1);
  assert.equal(state.invitations[0].invitation_id, 31);
  assert.equal(state.invitations[0].invited_at, '2026-03-09 12:00:00');
  assert.equal(calls.some(call =>
    call.sql.includes('UPDATE rfq_invitations') ||
    call.sql.includes('UPDATE providers')
  ), false);
  const requirementLock = calls.findIndex(call =>
    call.sql.includes('FROM requirements req') &&
    call.sql.endsWith('FOR UPDATE')
  );
  const rfqLock = calls.findIndex(call =>
    call.sql.startsWith('SELECT rfq_id, requirement_id, status') &&
    call.sql.endsWith('FOR UPDATE')
  );
  const itemsLock = calls.findIndex(call =>
    call.sql.includes('FROM requirement_items ri')
  );
  const invitationsLock = calls.findIndex(call =>
    call.sql.startsWith('SELECT invitation_id, provider_id')
  );
  assert.ok(requirementLock < rfqLock);
  assert.ok(rfqLock < itemsLock);
  assert.ok(itemsLock < invitationsLock);
});

test('rechecks the issue deadline after validation if Taipei midnight passes', async () => {
  const { db, calls, transaction } = makeDb();
  const clockTimes = [
    new Date('2026-03-10T15:59:59.000Z'),
    new Date('2026-03-10T16:00:00.000Z')
  ];

  await assert.rejects(
    issueRfq(db, {
      rfqId: 12,
      companyId: 3,
      clock: () => clockTimes.shift()
    }),
    error => {
      assert.ok(error instanceof RfqLifecycleError);
      assert.equal(error.status, 422);
      assert.match(error.message, /later than today in Asia\/Taipei/);
      return true;
    }
  );

  assert.equal(calls.some(call =>
    call.sql.startsWith('UPDATE rfqs')
  ), false);
  assert.equal(transaction.committed, 0);
  assert.equal(transaction.rolledBack, 1);
  assert.equal(transaction.released, 1);
});

test('does not issue when the requirement is not READY', async () => {
  const state = await assertLifecycleFailure(
    { requirementStatus: 'DRAFT' },
    db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
    422
  );
  assert.equal(state.rfqStatus, 'DRAFT');
});

test('rejects missing and malformed requirement items', async t => {
  await t.test('no items', async () => {
    await assertLifecycleFailure(
      { items: [] },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
  await t.test('invalid item', async () => {
    await assertLifecycleFailure(
      { items: [{ ...makeDb().state.items[0], item_description: '  ' }] },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
  await t.test('invalid quantity or missing unit', async () => {
    for (const item of [
      { ...makeDb().state.items[0], required_qty: '0' },
      { ...makeDb().state.items[0], matched_unit_id: null }
    ]) {
      await assertLifecycleFailure(
        { items: [item] },
        db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
        422
      );
    }
  });
  await t.test('invalid linked resource', async () => {
    await assertLifecycleFailure(
      {
        items: [{
          ...makeDb().state.items[0],
          resource_id: 5,
          matched_resource_id: 5,
          resource_company_id: 99,
          resource_unit_id: 1,
          resource_category_id: 4,
          resource_active: 1,
          classification_active: 1
        }]
      },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
});

test('rejects missing invitations and invitations for another company', async t => {
  await t.test('no invitations', async () => {
    await assertLifecycleFailure(
      { invitations: [] },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
  await t.test('foreign supplier', async () => {
    await assertLifecycleFailure(
      { providers: [{ provider_id: 51, company_id: 99 }] },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
});

test('uses Taipei calendar dates for strict issue and inclusive submission cutoffs', () => {
  assert.equal(taipeiDateString(new Date('2026-03-10T15:59:59.000Z')), '2026-03-10');
  assert.equal(taipeiDateString(new Date('2026-03-10T16:00:00.000Z')), '2026-03-11');
  assert.equal(isValidCalendarDate('2026-02-29'), false);
  assert.equal(isValidCalendarDate('2024-02-29'), true);

  const beforeTaipeiMidnight = new Date('2026-03-10T15:59:59.000Z');
  const atTaipeiMidnight = new Date('2026-03-10T16:00:00.000Z');
  assert.equal(isIssueDeadlineValid('2026-03-11', beforeTaipeiMidnight), true);
  assert.equal(isIssueDeadlineValid('2026-03-11', atTaipeiMidnight), false);
  assert.equal(isSubmissionDeadlineOpen('2026-03-10', beforeTaipeiMidnight), true);
  assert.equal(isSubmissionDeadlineOpen('2026-03-10', atTaipeiMidnight), false);
});

test('rejects invalid and non-future issue deadlines', async t => {
  await t.test('invalid calendar date', async () => {
    await assertLifecycleFailure(
      { deadline: '2026-02-30' },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
  await t.test('today in Taipei', async () => {
    await assertLifecycleFailure(
      { deadline: '2026-03-10' },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      422
    );
  });
});

test('rejects wrong-company, stale, duplicate, and repeated lifecycle actions', async t => {
  await t.test('wrong company cannot find RFQ', async () => {
    await assertLifecycleFailure(
      {},
      db => issueRfq(db, { rfqId: 12, companyId: 88, now: fixedNow }),
      404
    );
  });
  await t.test('already sent RFQ cannot be issued again', async () => {
    await assertLifecycleFailure(
      { rfqStatus: 'SENT' },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      409
    );
  });
  await t.test('second issue request is rejected', async () => {
    const { db } = makeDb();
    await issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow });
    await assert.rejects(
      issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      { status: 409 }
    );
  });
  await t.test('conditional update detects a concurrent transition', async () => {
    await assertLifecycleFailure(
      { affectedRowsOverride: 0 },
      db => issueRfq(db, { rfqId: 12, companyId: 3, now: fixedNow }),
      409
    );
  });
});

test('closes SENT RFQs manually, including before the response deadline', async () => {
  const { db, state, transaction } = makeDb({
    rfqStatus: 'SENT',
    deadline: '2026-03-09'
  });
  await closeRfq(db, { rfqId: 12, companyId: 3 });
  assert.equal(state.rfqStatus, 'CLOSED');
  assert.equal(transaction.committed, 1);
  assert.equal(transaction.rolledBack, 0);
});

test('rejects invalid or repeated close transitions', async t => {
  await t.test('draft cannot be closed', async () => {
    await assertLifecycleFailure(
      { rfqStatus: 'DRAFT' },
      db => closeRfq(db, { rfqId: 12, companyId: 3 }),
      409
    );
  });
  await t.test('closed RFQ cannot be closed again', async () => {
    await assertLifecycleFailure(
      { rfqStatus: 'CLOSED' },
      db => closeRfq(db, { rfqId: 12, companyId: 3 }),
      409
    );
  });
});

test('blocks DRAFT or CANCELLED requirement status when linked RFQs are issued or closed', () => {
  assert.equal(canSetRequirementStatus('DRAFT', ['DRAFT']), true);
  assert.equal(canSetRequirementStatus('CANCELLED', ['DRAFT']), true);
  for (const rfqStatus of ['SENT', 'CLOSED', 'AWARDED']) {
    assert.equal(canSetRequirementStatus('DRAFT', [rfqStatus]), false);
    assert.equal(canSetRequirementStatus('CANCELLED', [rfqStatus]), false);
    assert.equal(canSetRequirementStatus('READY', [rfqStatus]), true);
  }
});

test('locks requirement title and needed-by date only after RFQ publication', () => {
  const current = { title: 'Cement', needed_by: '2026-04-01' };
  const unchanged = { ...current };
  const changedTitle = { ...current, title: 'Concrete' };
  const changedDate = { ...current, needed_by: '2026-04-02' };

  assert.equal(canUpdateRequirementHeader(['DRAFT'], current, changedTitle), true);
  assert.equal(canUpdateRequirementHeader(['SENT'], current, unchanged), true);
  for (const status of ['SENT', 'CLOSED', 'AWARDED']) {
    assert.equal(
      canUpdateRequirementHeader([status], current, changedTitle),
      false
    );
    assert.equal(
      canUpdateRequirementHeader([status], current, changedDate),
      false
    );
  }
});

test('RFQ detail notices derive from persisted status, not URL parameters', () => {
  assert.deepEqual(rfqDetailStatusFlags('DRAFT'), {
    is_draft: true,
    is_sent: false,
    is_closed: false
  });
  assert.deepEqual(rfqDetailStatusFlags('SENT'), {
    is_draft: false,
    is_sent: true,
    is_closed: false
  });
  assert.deepEqual(rfqDetailStatusFlags('CLOSED'), {
    is_draft: false,
    is_sent: false,
    is_closed: true
  });
});

test('contractor project authorization denies an unrelated project', async () => {
  let queriedProjectId;
  const auth = createContractorAuth({
    async execute(sql, params) {
      assert.match(sql, /FROM projects p/);
      queriedProjectId = params[0];
      return [[]];
    }
  });
  const allowed = await auth.hasProjectAccess({
    companyId: 3,
    membershipId: 7,
    userId: 9
  }, 99);
  assert.equal(allowed, false);
  assert.equal(queriedProjectId, 99);
});
