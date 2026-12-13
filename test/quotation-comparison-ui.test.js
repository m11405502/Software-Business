const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');
const { buildRfqComparison } = require('../quotation-comparison');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'views', 'rfq-comparison.handlebars'),
  'utf8'
);
const render = Handlebars.compile(source);

function comparisonWithQuote() {
  return buildRfqComparison({
    rfq: {
      rfq_id: '44',
      title: 'Concrete and rebar',
      status: 'SENT',
      response_deadline: '2026-04-03',
      requirement_title: 'Structural materials',
      needed_by: '2026-04-10',
      project_name: 'North project'
    },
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
    quotationRows: [{
      quotation_id: '7',
      status: 'SUBMITTED',
      verification_status: 'VERIFIED',
      total_amount_twd: '20.00',
      provider_name: 'North Materials',
      quotation_item_id: '71',
      requirement_item_id: '100',
      offered_quantity: '10.000',
      unit_price_twd: '2.00',
      subtotal_twd: '20.00',
      proposed_delivery_date: '2026-04-10',
      item_note: 'Delivered in one batch.'
    }]
  });
}

test('PM comparison view is responsive, itemized, and returns to quotations', () => {
  const html = render({
    comparison: comparisonWithQuote(),
    returnToRfq: false
  });

  assert.match(html, /href="\/quotations"[^>]*>Back to Quotations/);
  assert.doesNotMatch(html, /href="\/rfqs\/44"/);
  assert.match(html, /table-responsive/);
  assert.match(html, /North Materials/);
  assert.match(html, /Actual total: TWD 20\.00/);
  assert.match(html, /10\.000 M3/);
  assert.match(html, /5\.000 TON/);
  assert.match(html, /Not offered/);
  assert.match(html, /Delivered in one batch\./);
  assert.match(html, /does not rank\s+suppliers or recommend an award/);
  assert.doesNotMatch(html, /Unit price[\s\S]*TWD 0\.00/);
});

test('Procurement Officer comparison view returns to the RFQ', () => {
  const html = render({
    comparison: comparisonWithQuote(),
    returnToRfq: true
  });

  assert.match(html, /href="\/rfqs\/44"[^>]*>Back to RFQ/);
});

test('comparison view renders an explicit empty state', () => {
  const comparison = buildRfqComparison({
    rfq: {
      rfq_id: '44',
      title: 'Concrete and rebar',
      status: 'CLOSED',
      response_deadline: '2026-04-03',
      requirement_title: 'Structural materials',
      needed_by: '2026-04-10',
      project_name: 'North project'
    },
    requiredItems: [],
    quotationRows: []
  });
  const html = render({ comparison, returnToRfq: true });

  assert.match(html, /No eligible verified itemized quotations/);
  assert.match(html, /Final comparison/);
  assert.match(html, /no requirement items to compare/);
});
