const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Handlebars = require('handlebars');
const {
  calculateLegacyHeaderTotal,
  calculateStoredLineSubtotal,
  calculateStoredQuotationTotal
} = require('../quotation-domain');
const { formatComparisonMoney } = require('../quotation-comparison');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
).replace(/\r\n/g, '\n');

function loadAwardResultHelper() {
  const start = appSource.indexOf('const quotationAwardResult =');
  const end = appSource.indexOf('\nconst positiveRouteId', start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  return vm.runInNewContext(
    `(() => { ${appSource.slice(start, end).trim()}; return quotationAwardResult; })()`
  );
}

const quotationAwardResult = loadAwardResultHelper();

function routeHandler(route, nextRoute, globals) {
  const marker = `app.get('${route}', async (req, res) => {`;
  const start = appSource.indexOf(marker);
  assert.notEqual(start, -1, `GET ${route} must be registered`);
  const callbackStart = appSource.indexOf('async (req, res) => {', start);
  const nextRouteStart = appSource.indexOf(nextRoute, callbackStart);
  const callbackEnd = appSource.lastIndexOf('\n});', nextRouteStart);
  assert.ok(nextRouteStart > callbackStart);
  assert.notEqual(callbackEnd, -1);
  return vm.runInNewContext(
    `(${appSource.slice(callbackStart, callbackEnd + 2)})`,
    globals
  );
}

function render(filename, context) {
  const template = Handlebars.compile(fs.readFileSync(
    path.join(__dirname, '..', 'views', filename),
    'utf8'
  ));
  return template(context);
}

async function loadQuotationList(rows) {
  const queries = [];
  let rendered;
  const handler = routeHandler(
    '/quotations',
    "app.get('/quotations/new'",
    {
      db: {
        async execute(sql) {
          queries.push(sql.replace(/\s+/g, ' ').trim());
          return [rows];
        }
      },
      COMPARABLE_RFQ_STATUSES: { SENT: true, CLOSED: true, AWARDED: true },
      quotationAwardResult,
      formatComparisonMoney,
      PROJECT_ROLE_CODES: {
        PROJECT_MANAGER: 'PROJECT_MANAGER',
        PROCUREMENT_OFFICER: 'PROCUREMENT_OFFICER'
      },
      classifyCoverage: () => 'COMPLETE',
      calculateLegacyHeaderTotal,
      console: { error() {} }
    }
  );
  await handler({
    contractor: {
      companyId: 3,
      membershipId: 18,
      userId: 27
    }
  }, {
    render(view, context) {
      rendered = { view, context };
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  });
  return { queries, rendered };
}

async function loadQuotationDetail(quotation, items = []) {
  const queries = [];
  let rendered;
  const handler = routeHandler(
    '/quotations/:id/edit',
    "app.post('/quotations/:id/update'",
    {
      db: {
        async execute(sql) {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          queries.push(normalized);
          return normalized.startsWith('SELECT q.quotation_id')
            ? [[quotation]]
            : [items];
        }
      },
      hasAnyProjectRole: async () => true,
      quotationAwardResult,
      formatComparisonMoney,
      PROJECT_ROLE_CODES: {
        PROJECT_MANAGER: 'PROJECT_MANAGER',
        PROCUREMENT_OFFICER: 'PROCUREMENT_OFFICER'
      },
      calculateLegacyHeaderTotal,
      calculateStoredQuotationTotal,
      calculateStoredLineSubtotal,
      console: { error() {} }
    }
  );
  await handler({
    params: { id: String(quotation.quotation_id) },
    contractor: { companyId: 3 }
  }, {
    render(view, context) {
      rendered = { view, context };
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  });
  return { queries, rendered };
}

function listRow({
  quotationId,
  rfqId,
  rfqStatus,
  awardedQuotationId = null
}) {
  return {
    quotation_id: quotationId,
    offered_quantity: '1.000',
    unit_price: '100.00',
    status: 'SUBMITTED',
    verification_status: 'VERIFIED',
    rfq_id: rfqId,
    rfq_title: `RFQ ${rfqId}`,
    rfq_status: rfqStatus,
    awarded_quotation_id: awardedQuotationId,
    provider_name: `Supplier ${quotationId}`,
    item_count: 1,
    valid_item_count: 1,
    required_item_count: 1,
    can_verify: 0,
    calculated_item_total: '80775.00'
  };
}

function detailRow({
  quotationId,
  rfqStatus,
  awardedQuotationId = null
}) {
  return {
    quotation_id: quotationId,
    offered_quantity: '1.000',
    unit_price: '25.00',
    notes: '',
    status: 'SUBMITTED',
    verification_status: 'VERIFIED',
    rfq_id: 44,
    requirement_id: 8,
    rfq_status: rfqStatus,
    rfq_title: 'RFQ title',
    awarded_quotation_id: awardedQuotationId,
    provider_name: 'Supplier',
    project_id: 2
  };
}

test('quotation list derives award outcomes from active engagement records', async () => {
  const { queries, rendered } = await loadQuotationList([
    listRow({
      quotationId: 101,
      rfqId: 44,
      rfqStatus: 'AWARDED',
      awardedQuotationId: 101
    }),
    listRow({
      quotationId: 102,
      rfqId: 44,
      rfqStatus: 'AWARDED',
      awardedQuotationId: 101
    }),
    listRow({
      quotationId: 201,
      rfqId: 45,
      rfqStatus: 'SENT'
    }),
    listRow({
      quotationId: 301,
      rfqId: 46,
      rfqStatus: 'CANCELLED'
    })
  ]);
  const groups = rendered.context.quotationGroups;
  const quotations = groups.flatMap(group => group.quotations);

  assert.equal(quotations[0].award_result_label, 'Awarded');
  assert.equal(quotations[0].award_result_badge_class, 'text-bg-success');
  assert.equal(quotations[1].award_result_label, 'Not awarded');
  assert.equal(quotations[1].award_result_badge_class, 'text-bg-secondary');
  assert.equal(quotations[2].award_result_label, 'Pending decision');
  assert.equal(quotations[2].award_result_badge_class, 'text-bg-secondary');
  assert.equal(quotations[3].award_result_label, 'RFQ cancelled');
  assert.equal(quotations[3].award_result_badge_class, 'text-bg-secondary');
  assert.equal(quotations[0].display_total_twd, '80,775.00');
  assert.equal(quotations[0].calculated_item_total, '80775.00');
  assert.equal(groups[0].show_comparison_link, true);
  assert.equal(groups[1].show_comparison_link, true);
  assert.equal(groups[2].show_comparison_link, false);
  assert.match(queries[0], /LEFT JOIN engagements award/);
  assert.match(queries[0], /award\.status = 'ACTIVE'/);
  assert.match(queries[0], /award\.quotation_id AS awarded_quotation_id/);

  const html = render('quotations.handlebars', rendered.context);
  assert.match(html, /Award Result/);
  assert.match(html, /text-bg-success">Awarded/);
  assert.match(html, /text-bg-secondary">Not awarded/);
  assert.match(html, /text-bg-secondary">Pending decision/);
  assert.match(html, /text-bg-secondary">RFQ cancelled/);
  assert.match(html, /SUBMITTED/);
  assert.match(html, /VERIFIED/);
  assert.equal((html.match(/Compare Quotations/g) || []).length, 2);
  assert.equal((html.match(/class="btn btn-sm btn-outline-primary">View<\/a>/g) || []).length, 4);
  assert.equal(
    (html.match(/class="btn btn-sm btn-outline-secondary">Compare Quotations<\/a>/g) || []).length,
    2
  );
  assert.match(html, /RFQ #44 - RFQ 44[\s\S]*href="\/rfqs\/44\/comparison"/);
  assert.equal(
    (html.match(/Verification does not constitute a supplier award\./g) || []).length,
    1
  );
  assert.match(html, />80,775\.00<\/td>/);
});

test('quotation detail derives and displays its award outcome without replacing existing statuses', async () => {
  const scenarios = [
    { rfqStatus: 'AWARDED', awardedQuotationId: 101, label: 'Awarded' },
    { rfqStatus: 'AWARDED', awardedQuotationId: 102, label: 'Not awarded' },
    { rfqStatus: 'CLOSED', awardedQuotationId: null, label: 'Pending decision' },
    { rfqStatus: 'CANCELLED', awardedQuotationId: null, label: 'RFQ cancelled' }
  ];
  const items = [{
    quotation_item_id: 71,
    requirement_item_id: 100,
    line_no: 1,
    item_description: 'Concrete',
    required_qty: '10.000',
    unit_code: 'M3',
    offered_quantity: '10.000',
    unit_price_twd: '8077.50',
    subtotal_twd: '80775.00',
    proposed_delivery_date: '2026-12-20',
    item_note: ''
  }];

  for (const scenario of scenarios) {
    const quotation = detailRow({
      quotationId: 101,
      rfqStatus: scenario.rfqStatus,
      awardedQuotationId: scenario.awardedQuotationId
    });
    const { queries, rendered } = await loadQuotationDetail(quotation, items);
    const viewModel = rendered.context.quotation;
    assert.equal(viewModel.award_result_label, scenario.label);
    assert.match(queries[0], /LEFT JOIN engagements award/);
    assert.match(queries[0], /award\.status = 'ACTIVE'/);
    assert.equal(viewModel.status, 'SUBMITTED');
    assert.equal(viewModel.verification_status, 'VERIFIED');
    assert.equal(viewModel.total_amount_twd, '80775.00');
    assert.equal(viewModel.display_total_amount_twd, '80,775.00');
    assert.equal(rendered.context.lineItems[0].unit_price_twd, '8077.50');
    assert.equal(rendered.context.lineItems[0].display_unit_price_twd, '8,077.50');
    assert.equal(rendered.context.lineItems[0].subtotal_twd, '80775.00');
    assert.equal(rendered.context.lineItems[0].display_subtotal_twd, '80,775.00');

    const html = render('quotation-edit.handlebars', {
      quotation: viewModel,
      lineItems: rendered.context.lineItems
    });
    assert.match(html, new RegExp(`Award Result:[\\s\\S]*${scenario.label}`));
    assert.match(html, /SUBMITTED/);
    assert.match(html, /VERIFIED/);
    assert.match(html, />8,077\.50<\/td>/);
    assert.match(html, />80,775\.00<\/td>/);
    assert.match(html, /text-end">80,775\.00<\/th>/);
    if (scenario.label === 'Awarded') {
      assert.match(html, /badge text-bg-success[\s\S]*Awarded/);
    } else {
      assert.match(html, /badge text-bg-secondary/);
    }
  }

  const editableHtml = render('quotation-edit.handlebars', {
    quotation: {
      ...detailRow({
        quotationId: 101,
        rfqStatus: 'CLOSED'
      }),
      read_only: false,
      total_amount_twd: '80775.00',
      display_total_amount_twd: '80,775.00',
      is_legacy: false
    },
    lineItems: [{
      ...items[0],
      has_legacy_precision: false,
      subtotal_twd: '80775.00',
      display_subtotal_twd: '80,775.00'
    }]
  });
  assert.match(editableHtml, /name="unit_price_twd"[^>]*value="8077\.50"/);
  assert.match(editableHtml, /id="quote-total-twd">80775\.00<\/th>/);
});
