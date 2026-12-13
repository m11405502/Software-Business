const test = require('node:test');
const assert = require('node:assert/strict');
const {
  authorizeRfqComparison,
  buildRfqComparison,
  parseRequiredQuantity,
  readRfqComparison
} = require('../quotation-comparison');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

const rfq = {
  rfq_id: '44',
  requirement_id: '31',
  title: 'Concrete and rebar',
  status: 'SENT',
  response_deadline: '2026-04-03',
  requirement_title: 'Structural materials',
  needed_by: '2026-04-10',
  project_id: '22',
  project_name: 'North project'
};

const requiredItems = [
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
];

function quotationRows({
  id,
  supplier = `Supplier ${id}`,
  status = 'SUBMITTED',
  verificationStatus = 'VERIFIED',
  total = '40.00',
  items = []
}) {
  const header = {
    quotation_id: String(id),
    status,
    verification_status: verificationStatus,
    total_amount_twd: total,
    provider_name: supplier
  };
  if (items.length === 0) {
    return [{
      ...header,
      quotation_item_id: null,
      requirement_item_id: null
    }];
  }
  return items.map((item, index) => ({
    ...header,
    quotation_item_id: `${id}${index + 1}`,
    offered_quantity: '1.000',
    unit_price_twd: '1.00',
    subtotal_twd: '1.00',
    proposed_delivery_date: null,
    item_note: null,
    ...item
  }));
}

function build(rows, options = {}) {
  return buildRfqComparison({
    rfq: { ...rfq, ...(options.rfq || {}) },
    requiredItems: options.requiredItems || requiredItems,
    quotationRows: rows
  });
}

test('authorizes comparison only inside the active RFQ company and project', async t => {
  await t.test('assigned PM or Procurement Officer may compare', async () => {
    const calls = [];
    const db = {
      async execute(sql, params) {
        calls.push({ sql, params });
        return [[{ project_id: 22 }]];
      }
    };
    const roleCalls = [];
    const contractorAuth = {
      async hasAnyProjectRole(contractor, projectId, roles) {
        roleCalls.push({ contractor, projectId, roles });
        return true;
      }
    };
    const contractor = { companyId: 3, membershipId: 18, userId: 27 };

    assert.deepEqual(await authorizeRfqComparison(
      db,
      contractorAuth,
      contractor,
      44
    ), { status: 200 });
    assert.deepEqual(calls[0].params, [44, 3]);
    assert.match(calls[0].sql, /r\.company_id = \?/);
    assert.match(calls[0].sql, /p\.company_id = r\.company_id/);
    assert.match(calls[0].sql, /p\.status = 'ACTIVE'/);
    assert.deepEqual(roleCalls, [{
      contractor,
      projectId: 22,
      roles: [
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
        PROJECT_ROLE_CODES.PROJECT_MANAGER
      ]
    }]);
  });

  await t.test('an unrelated company cannot resolve an RFQ', async () => {
    let roleCheckCalled = false;
    const result = await authorizeRfqComparison(
      {
        async execute(sql, params) {
          assert.deepEqual(params, [44, 99]);
          assert.match(sql, /r\.company_id = \?/);
          return [[]];
        }
      },
      {
        async hasAnyProjectRole() {
          roleCheckCalled = true;
          return true;
        }
      },
      { companyId: 99, membershipId: 18, userId: 27 },
      44
    );

    assert.deepEqual(result, { status: 404 });
    assert.equal(roleCheckCalled, false);
  });

  await t.test('an unrelated project assignment is denied', async () => {
    const result = await authorizeRfqComparison(
      { async execute() { return [[{ project_id: 22 }]]; } },
      { async hasAnyProjectRole() { return false; } },
      { companyId: 3, membershipId: 18, userId: 27 },
      44
    );
    assert.deepEqual(result, { status: 403 });
  });
});

test('read uses a bounded read-only consistent snapshot and company scope', async () => {
  const calls = [];
  let committed = 0;
  let released = 0;
  const connection = {
    async query(sql) {
      calls.push({ sql, params: undefined });
      assert.match(sql, /WITH CONSISTENT SNAPSHOT, READ ONLY/);
      return [[], []];
    },
    async execute(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM rfqs r')) return [[rfq]];
      if (sql.includes('FROM requirement_items ri')) {
        return [requiredItems];
      }
      if (sql.includes('FROM rfq_invitations inv')) return [[]];
      assert.fail(`Unexpected query: ${sql}`);
    },
    async commit() {
      committed++;
    },
    async rollback() {
      assert.fail('Read snapshot must not be rolled back on success.');
    },
    release() {
      released++;
    }
  };
  const comparison = await readRfqComparison(
    { async getConnection() { return connection; } },
    { rfqId: 44, companyId: 3 }
  );

  assert.equal(comparison.supportedStatus, true);
  assert.equal(comparison.hasQuotations, false);
  assert.equal(calls.length, 4);
  assert.match(calls[0].sql, /WITH CONSISTENT SNAPSHOT, READ ONLY/);
  assert.deepEqual(calls[1].params, [44, 3]);
  assert.match(calls[1].sql, /r\.company_id = \?/);
  assert.deepEqual(calls[2].params, ['31']);
  assert.deepEqual(calls[3].params, [44, 3]);
  assert.match(calls[3].sql, /r\.company_id = \?/);
  assert.equal(committed, 1);
  assert.equal(released, 1);
});

test('DRAFT and CANCELLED RFQs are rejected before loading comparison rows', async t => {
  for (const status of ['DRAFT', 'CANCELLED']) {
    await t.test(status, async () => {
      let reads = 0;
      const connection = {
        async query() { return [[], []]; },
        async execute(sql) {
          reads++;
          return [[{ ...rfq, status }]];
        },
        async commit() {},
        async rollback() {},
        release() {}
      };
      const comparison = await readRfqComparison(
        { async getConnection() { return connection; } },
        { rfqId: 44, companyId: 3 }
      );
      assert.equal(comparison.supportedStatus, false);
      assert.equal(reads, 1);
    });
  }
});

test('SENT, CLOSED, and AWARDED RFQs are preliminary, final, and historical', () => {
  for (const [status, label] of [
    ['SENT', 'Preliminary comparison'],
    ['CLOSED', 'Final comparison'],
    ['AWARDED', 'Historical comparison']
  ]) {
    const comparison = build([], { rfq: { status } });
    assert.equal(comparison.supportedStatus, true);
    assert.equal(comparison.modeLabel, label);
    assert.equal(comparison.is_preliminary, status === 'SENT');
    assert.equal(comparison.is_historical, status === 'AWARDED');
  }
});

test('only submitted and verified quotations enter comparison', () => {
  const rows = [
    ...quotationRows({ id: 1, status: 'DRAFT' }),
    ...quotationRows({ id: 2, verificationStatus: 'PENDING_PM' }),
    ...quotationRows({ id: 3, verificationStatus: 'REJECTED' }),
    ...quotationRows({
      id: 4,
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '2.00',
          subtotal_twd: '20.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '4.00',
          subtotal_twd: '20.00'
        }
      ]
    })
  ];

  const comparison = build(rows);
  assert.deepEqual(
    comparison.quotations.map(quote => quote.quotationId),
    ['4']
  );
  assert.equal(comparison.verifiedQuotationCount, 1);
});

test('preserves complete and partial coverage, missing lines, and zero-price offers', () => {
  const comparison = build([
    ...quotationRows({
      id: 1,
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '2.00',
          subtotal_twd: '20.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '4.00',
          subtotal_twd: '20.00'
        }
      ]
    }),
    ...quotationRows({
      id: 2,
      total: '0.00',
      items: [{
        requirement_item_id: '100',
        offered_quantity: '8.000',
        unit_price_twd: '0.00',
        subtotal_twd: '0.00'
      }]
    })
  ]);
  const [complete, partial] = comparison.quotations;

  assert.equal(complete.coverageLabel, 'Complete item coverage');
  assert.equal(complete.quantityLabel, 'Required quantities met');
  assert.equal(partial.coverageLabel, 'Partial item coverage (1 missing)');
  assert.equal(partial.quantityLabel, 'Quantities differ from requirements');
  assert.equal(comparison.matrixItems[0].offers[1].offered, true);
  assert.equal(comparison.matrixItems[0].offers[1].unitPriceTwd, '0.00');
  assert.equal(comparison.matrixItems[1].offers[1].offered, false);
  assert.equal(
    Object.hasOwn(comparison.matrixItems[1].offers[1], 'unitPriceTwd'),
    false
  );
  assert.equal(
    comparison.matrixItems[1].offers[1].deliveryStatus,
    'NOT_OFFERED'
  );
});

test('distinguishes insufficient, exact, and excess quantities per unit', () => {
  const comparison = build([
    ...quotationRows({
      id: 1,
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '9.999',
          unit_price_twd: '1.00',
          subtotal_twd: '10.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '1.00',
          subtotal_twd: '5.00'
        }
      ],
      total: '15.00'
    }),
    ...quotationRows({
      id: 2,
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '1.00',
          subtotal_twd: '10.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.001',
          unit_price_twd: '1.00',
          subtotal_twd: '5.00'
        }
      ],
      total: '15.00'
    })
  ]);

  assert.equal(
    comparison.matrixItems[0].offers[0].quantityStatus,
    'INSUFFICIENT'
  );
  assert.equal(
    comparison.matrixItems[1].offers[0].quantityStatus,
    'EXACT'
  );
  assert.equal(
    comparison.matrixItems[0].offers[1].quantityStatus,
    'EXACT'
  );
  assert.equal(
    comparison.matrixItems[1].offers[1].quantityStatus,
    'EXCESS'
  );
});

test('uses exact decimal quantity and monetary helpers for historical precision', () => {
  assert.equal(parseRequiredQuantity('10000000000.125'), 10000000000125n);
  assert.equal(parseRequiredQuantity('99999999999.999'), 99999999999999n);
  assert.equal(parseRequiredQuantity('100000000000.000'), null);

  const comparison = build([
    ...quotationRows({
      id: 1,
      total: '0.68',
      items: [{
        requirement_item_id: '100',
        offered_quantity: '1.234',
        unit_price_twd: '0.55',
        subtotal_twd: '0.68'
      }]
    })
  ], {
    requiredItems: [{
      ...requiredItems[0],
      required_qty: '1.234'
    }]
  });

  assert.equal(comparison.quotations[0].actualTotalTwd, '0.68');
  assert.equal(comparison.matrixItems[0].offers[0].offeredQuantity, '1.234');
  assert.equal(comparison.matrixItems[0].offers[0].subtotalTwd, '0.68');
});

test('compares proposed delivery dates by calendar day and distinguishes missing dates', () => {
  const comparison = build([
    ...quotationRows({
      id: 1,
      total: '3.00',
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '0.10',
          subtotal_twd: '1.00',
          proposed_delivery_date: '2026-04-10'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '0.40',
          subtotal_twd: '2.00',
          proposed_delivery_date: '2026-04-11'
        }
      ]
    }),
    ...quotationRows({
      id: 2,
      total: '1.00',
      items: [{
        requirement_item_id: '100',
        offered_quantity: '10.000',
        unit_price_twd: '0.10',
        subtotal_twd: '1.00',
        proposed_delivery_date: null
      }]
    })
  ]);

  assert.equal(
    comparison.matrixItems[0].offers[0].deliveryStatus,
    'ON_TIME'
  );
  assert.equal(
    comparison.matrixItems[1].offers[0].deliveryStatus,
    'LATE'
  );
  assert.equal(
    comparison.matrixItems[0].offers[1].deliveryStatus,
    'UNSPECIFIED'
  );
  assert.equal(
    comparison.matrixItems[1].offers[1].deliveryStatus,
    'NOT_OFFERED'
  );
});

test('empty result and inconsistent legacy quotations are reported, not repaired', () => {
  const empty = build([]);
  assert.equal(empty.hasQuotations, false);
  assert.equal(empty.verifiedQuotationCount, 0);
  assert.equal(empty.matrixItems.length, requiredItems.length);

  const comparison = build([
    ...quotationRows({ id: 1 }),
    ...quotationRows({
      id: 2,
      items: [{
        requirement_item_id: '100',
        offered_quantity: '10.000',
        unit_price_twd: '2.00',
        subtotal_twd: '19.99'
      }]
    }),
    ...quotationRows({
      id: 3,
      total: '20.00',
      items: [{
        requirement_item_id: '999',
        offered_quantity: '10.000',
        unit_price_twd: '2.00',
        subtotal_twd: '20.00'
      }]
    })
  ]);

  assert.equal(comparison.hasQuotations, false);
  assert.equal(comparison.comparisonIssues.length, 3);
  assert.match(
    comparison.comparisonIssues[0].issues.join(' '),
    /header-only/
  );
  assert.match(
    comparison.comparisonIssues[1].issues.join(' '),
    /inconsistent/
  );
  assert.match(
    comparison.comparisonIssues[2].issues.join(' '),
    /outside this RFQ/
  );
});

test('incompatible offer scopes receive different groups without ranking', () => {
  const comparison = build([
    ...quotationRows({
      id: 1,
      total: '40.00',
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '2.00',
          subtotal_twd: '20.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '4.00',
          subtotal_twd: '20.00'
        }
      ]
    }),
    ...quotationRows({
      id: 2,
      total: '20.00',
      items: [{
        requirement_item_id: '100',
        offered_quantity: '10.000',
        unit_price_twd: '2.00',
        subtotal_twd: '20.00'
      }]
    }),
    ...quotationRows({
      id: 3,
      total: '45.00',
      items: [
        {
          requirement_item_id: '100',
          offered_quantity: '10.000',
          unit_price_twd: '2.00',
          subtotal_twd: '20.00'
        },
        {
          requirement_item_id: '200',
          offered_quantity: '5.000',
          unit_price_twd: '5.00',
          subtotal_twd: '25.00'
        }
      ]
    })
  ]);

  assert.equal(comparison.quotations[0].scopeGroup, 1);
  assert.equal(comparison.quotations[1].scopeGroup, 2);
  assert.equal(comparison.quotations[2].scopeGroup, 1);
  assert.equal(comparison.quotations[0].actualTotalTwd, '40.00');
  assert.equal(comparison.quotations[1].actualTotalTwd, '20.00');
  assert.equal(comparison.quotations[2].actualTotalTwd, '45.00');
  assert.equal(
    Object.prototype.hasOwnProperty.call(comparison.quotations[0], 'rank'),
    false
  );
});
