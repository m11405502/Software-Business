const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  QuotationLifecycleError,
  submitQuotation,
  verifyQuotation
} = require('../quotation-lifecycle');

const beforeTaipeiDeadline = new Date('2026-03-10T15:59:59.000Z');

function makeDb(overrides = {}) {
  const state = {
    quotationId: 12,
    invitationId: 31,
    rfqId: 44,
    requirementId: 7,
    projectId: 8,
    companyId: 3,
    providerId: 51,
    requirementStatus: 'READY',
    rfqStatus: 'SENT',
    deadline: '2026-03-10',
    quotationStatus: 'DRAFT',
    verificationStatus: 'UNVERIFIED',
    verifiedNote: null,
    requirementItemIds: [101, 102],
    items: [{
      quotation_item_id: 901,
      requirement_item_id: 101,
      offered_quantity: '1.234',
      unit_price_twd: '0.55',
      subtotal_twd: '0.00',
      proposed_delivery_date: '2026-03-20',
      item_note: null
    }],
    providerCompanyId: 3,
    assignedProjectRoles: [],
    quoteUpdateAffectedRows: 1,
    calls: [],
    transaction: { began: 0, committed: 0, rolledBack: 0, released: 0 },
    ...overrides
  };

  const connection = {
    async beginTransaction() {
      state.transactionSnapshot = {
        items: state.items.map(item => ({ ...item })),
        quotationStatus: state.quotationStatus,
        verificationStatus: state.verificationStatus,
        totalAmountTwd: state.totalAmountTwd,
        verifiedNote: state.verifiedNote
      };
      state.transaction.began++;
    },
    async commit() {
      state.transaction.committed++;
    },
    async rollback() {
      if (state.transactionSnapshot) {
        state.items = state.transactionSnapshot.items;
        state.quotationStatus = state.transactionSnapshot.quotationStatus;
        state.verificationStatus = state.transactionSnapshot.verificationStatus;
        state.totalAmountTwd = state.transactionSnapshot.totalAmountTwd;
        state.verifiedNote = state.transactionSnapshot.verifiedNote;
      }
      state.transaction.rolledBack++;
    },
    release() {
      state.transaction.released++;
    },
    async execute(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      state.calls.push({ sql: normalized, params });

      if (normalized.startsWith('SELECT inv.invitation_id, inv.rfq_id')) {
        return [[{
          invitation_id: state.invitationId,
          rfq_id: state.rfqId,
          requirement_id: state.requirementId,
          company_id: state.companyId
        }]];
      }
      if (normalized.startsWith('SELECT requirement_id, project_id, status FROM requirements')) {
        return [[{
          requirement_id: state.requirementId,
          project_id: state.projectId,
          status: state.requirementStatus
        }]];
      }
      if (normalized.startsWith('SELECT rfq_id, requirement_id, company_id, status')) {
        return [[{
          rfq_id: state.rfqId,
          requirement_id: state.requirementId,
          company_id: state.companyId,
          status: state.rfqStatus,
          response_deadline: state.deadline
        }]];
      }
      if (normalized.startsWith('SELECT invitation_id, rfq_id, provider_id')) {
        return [[{
          invitation_id: state.invitationId,
          rfq_id: state.rfqId,
          provider_id: state.providerId
        }]];
      }
      if (normalized.startsWith('SELECT company_id FROM providers')) {
        return [[{ company_id: state.providerCompanyId }]];
      }
      if (normalized.startsWith('SELECT quotation_id, invitation_id, status')) {
        return [[{
          quotation_id: state.quotationId,
          invitation_id: state.invitationId,
          status: state.quotationStatus,
          verification_status: state.verificationStatus
        }]];
      }
      if (normalized.startsWith('SELECT p.project_id FROM projects p')) {
        const roleCode = params[params.length - 1];
        return [state.assignedProjectRoles.includes(roleCode)
          ? [{ project_id: state.projectId }]
          : []];
      }
      if (normalized.startsWith('SELECT item_id FROM requirement_items')) {
        return [state.requirementItemIds.map(item_id => ({ item_id }))];
      }
      if (normalized.startsWith('SELECT quotation_item_id, requirement_item_id')) {
        return [state.items];
      }
      if (normalized.startsWith('UPDATE quotation_items')) {
        const [subtotal] = params;
        const item = state.items.find(row =>
          Number(row.quotation_item_id) === Number(params[1])
        );
        if (!item) return [{ affectedRows: 0 }];
        item.subtotal_twd = subtotal;
        return [{ affectedRows: 1 }];
      }
      if (normalized.startsWith("UPDATE quotations SET status = 'SUBMITTED'")) {
        if (state.quoteUpdateAffectedRows === 1) {
          state.quotationStatus = 'SUBMITTED';
          state.verificationStatus = 'PENDING_PM';
          state.totalAmountTwd = params[0];
        }
        return [{ affectedRows: state.quoteUpdateAffectedRows }];
      }
      if (normalized.startsWith('UPDATE quotations SET verification_status = ?')) {
        if (state.verifyUpdateAffectedRows === 0) {
          return [{ affectedRows: 0 }];
        }
        state.verificationStatus = params[0];
        state.verifiedNote = params[1];
        return [{ affectedRows: 1 }];
      }
      assert.fail(`Unexpected SQL in quotation lifecycle test: ${normalized}`);
    }
  };

  return {
    db: { getConnection: async () => connection },
    state
  };
}

async function assertSubmissionFailure(overrides, providerId, clock, status) {
  const { db, state } = makeDb(overrides);
  await assert.rejects(
    submitQuotation(db, {
      quotationId: 12,
      authenticatedProviderId: providerId,
      clock
    }),
    error => {
      assert.ok(error instanceof QuotationLifecycleError);
      assert.equal(error.status, status);
      return true;
    }
  );
  assert.equal(state.transaction.committed, 0);
  assert.equal(state.transaction.rolledBack, 1);
  assert.equal(state.transaction.released, 1);
  assert.equal(state.quotationStatus, overrides.quotationStatus || 'DRAFT');
  return state;
}

test('submits a valid partial quote atomically and recalculates stored amounts', async () => {
  const { db, state } = makeDb();
  const result = await submitQuotation(db, {
    quotationId: 12,
    authenticatedProviderId: 51,
    clock: () => beforeTaipeiDeadline
  });

  assert.equal(result.coverageStatus, 'PARTIAL');
  assert.equal(result.completeCoverage, false);
  assert.equal(result.totalAmountTwd, '0.68');
  assert.equal(state.items[0].subtotal_twd, '0.68');
  assert.equal(state.totalAmountTwd, '0.68');
  assert.equal(state.quotationStatus, 'SUBMITTED');
  assert.equal(state.verificationStatus, 'PENDING_PM');
  assert.equal(state.transaction.committed, 1);
  assert.equal(state.transaction.rolledBack, 0);
  assert.equal(state.transaction.released, 1);

  const lockSql = state.calls
    .filter(call => call.sql.endsWith('FOR UPDATE'))
    .map(call => call.sql);
  const requirementLock = lockSql.findIndex(sql =>
    sql.startsWith('SELECT requirement_id, project_id, status FROM requirements')
  );
  const rfqLock = lockSql.findIndex(sql =>
    sql.startsWith('SELECT rfq_id, requirement_id, company_id, status')
  );
  const invitationLock = lockSql.findIndex(sql =>
    sql.startsWith('SELECT invitation_id, rfq_id, provider_id')
  );
  const quotationLock = lockSql.findIndex(sql =>
    sql.startsWith('SELECT quotation_id, invitation_id, status')
  );
  const itemsLock = lockSql.findIndex(sql =>
    sql.startsWith('SELECT quotation_item_id, requirement_item_id')
  );
  assert.ok(requirementLock < rfqLock);
  assert.ok(rfqLock < invitationLock);
  assert.ok(invitationLock < quotationLock);
  assert.ok(quotationLock < itemsLock);
});

test('accepts the Taipei deadline date through the inclusive cutoff', async () => {
  const { db, state } = makeDb();
  await submitQuotation(db, {
    quotationId: 12,
    authenticatedProviderId: 51,
    clock: () => beforeTaipeiDeadline
  });
  assert.equal(state.quotationStatus, 'SUBMITTED');
});

test('rejects invalid RFQ, deadline, supplier ownership, and duplicate state', async t => {
  await t.test('RFQ is not SENT', async () => {
    await assertSubmissionFailure(
      { rfqStatus: 'CLOSED' }, 51, () => beforeTaipeiDeadline, 409
    );
  });
  await t.test('source requirement is no longer READY', async () => {
    await assertSubmissionFailure(
      { requirementStatus: 'CANCELLED' },
      51,
      () => beforeTaipeiDeadline,
      409
    );
  });
  await t.test('deadline expired at Taipei midnight', async () => {
    const state = await assertSubmissionFailure(
      {},
      51,
      () => new Date('2026-03-10T16:00:00.000Z'),
      422
    );
    assert.equal(state.quotationStatus, 'DRAFT');
    assert.equal(state.items[0].subtotal_twd, '0.00');
  });
  await t.test('authenticated supplier does not own invitation', async () => {
    await assertSubmissionFailure(
      {}, 52, () => beforeTaipeiDeadline, 403
    );
  });
  await t.test('invitation ID alone cannot authenticate a supplier', async () => {
    const { db, state } = makeDb();
    await assert.rejects(
      submitQuotation(db, { quotationId: 12, clock: () => beforeTaipeiDeadline }),
      { status: 403 }
    );
    assert.equal(state.transaction.began, 0);
    assert.equal(state.transaction.released, 0);
  });
  await t.test('invited provider does not belong to RFQ company', async () => {
    await assertSubmissionFailure(
      { providerCompanyId: 99 }, 51, () => beforeTaipeiDeadline, 403
    );
  });
  await t.test('duplicate submission is rejected', async () => {
    await assertSubmissionFailure(
      { quotationStatus: 'SUBMITTED' }, 51, () => beforeTaipeiDeadline, 409
    );
  });
  await t.test('conditional status update rejects a stale request', async () => {
    await assertSubmissionFailure(
      { quoteUpdateAffectedRows: 0 },
      51,
      () => beforeTaipeiDeadline,
      409
    );
  });
});

test('rejects invalid, duplicate, empty, and overflowing quotation lines', async t => {
  await t.test('line references another requirement', async () => {
    await assertSubmissionFailure(
      {
        items: [{
          quotation_item_id: 901,
          requirement_item_id: 999,
          offered_quantity: '1.00',
          unit_price_twd: '1.00',
          subtotal_twd: '1.00',
          proposed_delivery_date: null,
          item_note: null
        }]
      },
      51,
      () => beforeTaipeiDeadline,
      422
    );
  });
  await t.test('duplicate item references', async () => {
    const item = makeDb().state.items[0];
    await assertSubmissionFailure(
      { items: [item, { ...item, quotation_item_id: 902 }] },
      51,
      () => beforeTaipeiDeadline,
      422
    );
  });
  await t.test('no line items', async () => {
    await assertSubmissionFailure(
      { items: [] }, 51, () => beforeTaipeiDeadline, 422
    );
  });
  await t.test('grand total overflows DECIMAL(14,2)', async () => {
    await assertSubmissionFailure(
      {
        items: [101, 102].map((requirement_item_id, index) => ({
          quotation_item_id: 901 + index,
          requirement_item_id,
          offered_quantity: '9999999999.99',
          unit_price_twd: '100.00',
          subtotal_twd: '0.00',
          proposed_delivery_date: null,
          item_note: null
        }))
      },
      51,
      () => beforeTaipeiDeadline,
      422
    );
  });
});

test('contractor submission endpoint cannot call supplier submission logic', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'app.js'),
    'utf8'
  );
  const start = source.indexOf("app.post('/quotations/:id/submit'");
  assert.notEqual(start, -1);
  const end = source.indexOf('\napp.post(', start + 1);
  const routeBody = source.slice(start, end);
  assert.match(routeBody, /res\.status\(403\)/);
  assert.doesNotMatch(routeBody, /submitQuotation/);
});

test('Procurement Officer cannot verify or reject a quotation', async () => {
  const { db, state } = makeDb({
    quotationStatus: 'SUBMITTED',
    verificationStatus: 'PENDING_PM',
    assignedProjectRoles: ['PROCUREMENT_OFFICER']
  });
  await assert.rejects(
    verifyQuotation(db, {
      quotationId: 12,
      contractor: { companyId: 3, membershipId: 18, userId: 27 },
      decision: 'VERIFIED'
    }),
    error => {
      assert.ok(error instanceof QuotationLifecycleError);
      assert.equal(error.status, 403);
      return true;
    }
  );
  assert.equal(state.transaction.committed, 0);
  assert.equal(state.transaction.rolledBack, 1);
  assert.equal(state.verificationStatus, 'PENDING_PM');
  assert.equal(state.calls.some(call =>
    call.sql.startsWith('UPDATE quotations SET verification_status = ?')
  ), false);
});

test('authorized PM can verify or reject only PENDING_PM submissions', async t => {
  for (const decision of ['VERIFIED', 'REJECTED']) {
    await t.test(decision, async () => {
      const { db, state } = makeDb({
        quotationStatus: 'SUBMITTED',
        verificationStatus: 'PENDING_PM',
        assignedProjectRoles: ['PROJECT_MANAGER'],
        totalAmountTwd: '88.88'
      });
      const originalItems = structuredClone(state.items);
      const result = await verifyQuotation(db, {
        quotationId: 12,
        contractor: { companyId: 3, membershipId: 18, userId: 27 },
        decision,
        note: decision === 'REJECTED' ? 'Insufficient supporting detail.' : ''
      });

      assert.deepEqual(result, {
        quotationId: 12,
        verificationStatus: decision
      });
      assert.equal(state.quotationStatus, 'SUBMITTED');
      assert.equal(state.verificationStatus, decision);
      assert.equal(state.totalAmountTwd, '88.88');
      assert.deepEqual(state.items, originalItems);
      assert.equal(
        state.verifiedNote,
        decision === 'REJECTED' ? 'Insufficient supporting detail.' : null
      );
      assert.equal(state.transaction.committed, 1);
      assert.equal(state.transaction.rolledBack, 0);
      assert.equal(state.transaction.released, 1);
      const update = state.calls.find(call =>
        call.sql.startsWith('UPDATE quotations SET verification_status = ?')
      );
      assert.match(update.sql, /status = 'SUBMITTED'/);
      assert.match(update.sql, /verification_status = 'PENDING_PM'/);
      assert.doesNotMatch(update.sql, /SET\s+status\s*=/i);
      const locks = state.calls.filter(call => call.sql.endsWith('FOR UPDATE'));
      const requirementLock = locks.findIndex(call =>
        call.sql.startsWith('SELECT requirement_id, project_id, status')
      );
      const rfqLock = locks.findIndex(call =>
        call.sql.startsWith('SELECT rfq_id, requirement_id, company_id, status')
      );
      const invitationLock = locks.findIndex(call =>
        call.sql.startsWith('SELECT invitation_id, rfq_id, provider_id')
      );
      const quotationLock = locks.findIndex(call =>
        call.sql.startsWith('SELECT quotation_id, invitation_id, status')
      );
      const roleLock = locks.findIndex(call =>
        call.sql.startsWith('SELECT p.project_id FROM projects p')
      );
      assert.ok(requirementLock < rfqLock);
      assert.ok(rfqLock < invitationLock);
      assert.ok(invitationLock < quotationLock);
      assert.ok(quotationLock < roleLock);
    });
  }
});

test('verification rejects invalid, repeated, stale, and cross-company requests', async t => {
  await t.test('missing rejection reason', async () => {
    const { db, state } = makeDb();
    await assert.rejects(
      verifyQuotation(db, {
        quotationId: 12,
        contractor: { companyId: 3, membershipId: 18, userId: 27 },
        decision: 'REJECTED'
      }),
      error => error instanceof QuotationLifecycleError && error.status === 400
    );
    assert.equal(state.transaction.began, 0);
  });

  await t.test('already rejected cannot be verified', async () => {
    const { db, state } = makeDb({
      quotationStatus: 'SUBMITTED',
      verificationStatus: 'REJECTED',
      assignedProjectRoles: ['PROJECT_MANAGER']
    });
    await assert.rejects(
      verifyQuotation(db, {
        quotationId: 12,
        contractor: { companyId: 3, membershipId: 18, userId: 27 },
        decision: 'VERIFIED'
      }),
      error => error instanceof QuotationLifecycleError && error.status === 409
    );
    assert.equal(state.transaction.rolledBack, 1);
    assert.equal(state.verificationStatus, 'REJECTED');
  });

  await t.test('stale conditional update rolls back', async () => {
    const { db, state } = makeDb({
      quotationStatus: 'SUBMITTED',
      verificationStatus: 'PENDING_PM',
      assignedProjectRoles: ['PROJECT_MANAGER'],
      verifyUpdateAffectedRows: 0
    });
    await assert.rejects(
      verifyQuotation(db, {
        quotationId: 12,
        contractor: { companyId: 3, membershipId: 18, userId: 27 },
        decision: 'VERIFIED'
      }),
      error => error instanceof QuotationLifecycleError && error.status === 409
    );
    assert.equal(state.transaction.committed, 0);
    assert.equal(state.transaction.rolledBack, 1);
    assert.equal(state.verificationStatus, 'PENDING_PM');
  });

  await t.test('cross-company actor cannot resolve the quotation', async () => {
    const { db, state } = makeDb({
      quotationStatus: 'SUBMITTED',
      verificationStatus: 'PENDING_PM',
      assignedProjectRoles: ['PROJECT_MANAGER']
    });
    await assert.rejects(
      verifyQuotation(db, {
        quotationId: 12,
        contractor: { companyId: 99, membershipId: 18, userId: 27 },
        decision: 'VERIFIED'
      }),
      error => error instanceof QuotationLifecycleError && error.status === 404
    );
    assert.equal(state.transaction.rolledBack, 1);
  });
});
