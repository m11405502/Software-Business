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
  const comparison = comparisonWithQuote();
  const quotationSummaries = comparison.quotations.map(quotation => ({
    ...quotation,
    isAwarded: false
  }));
  const html = render({
    comparison,
    quotationSummaries,
    awardQuotationIncluded: false,
    returnToRfq: false
  });

  assert.match(html, /href="\/quotations"[^>]*>Back to Quotations/);
  assert.doesNotMatch(html, /href="\/rfqs\/44"/);
  assert.match(html, /table-responsive/);
  assert.match(html, /North Materials/);
  assert.match(html, /Quotation summary/);
  assert.match(html, /Quotation ID/);
  assert.match(html, /#7/);
  assert.match(html, /Total quotation amount \(TWD\)/);
  assert.match(html, />20\.00<\/td>/);
  assert.match(html, /Partial item coverage \(1 missing\)/);
  assert.match(html, /Quantity fulfillment for offered items/);
  assert.match(html, /Quantities match where offered/);
  assert.match(html, /Offer scope group/);
  assert.match(html, /Offer scope 1/);
  assert.match(html, /Recorded award result/);
  assert.match(html, /No recorded supplier award/);
  assert.match(html, /Item 1/);
  assert.match(html, /Required quantity:[\s\S]*10\.000 M3/);
  assert.match(html, /Required quantity:[\s\S]*5\.000 TON/);
  assert.match(html, /Offered quantity/);
  assert.match(html, /10\.000 M3/);
  assert.match(html, /Unit price \(TWD\)/);
  assert.match(html, /Subtotal \(TWD\)/);
  assert.match(html, /Quantity fulfillment/);
  assert.match(html, /Exact quantity/);
  assert.match(html, /Proposed delivery date/);
  assert.match(html, /2026-04-10/);
  assert.match(html, /Schedule vs needed-by/);
  assert.match(html, /On time/);
  assert.match(html, /Not offered/);
  assert.match(html, /This required item is missing from this quotation/);
  const missingItemSection = html.match(
    /aria-label="Item 2: Rebar">([\s\S]*?)<\/section>/
  );
  assert.ok(missingItemSection, 'missing resource must have its own item section');
  assert.doesNotMatch(missingItemSection[1], /0\.00/);
  assert.match(html, /Delivered in one batch\./);
  assert.match(html, /does not rank\s+suppliers or recommend an award/);
  assert.match(html, /totals across different\s+scopes or quantities are not directly comparable/);
  assert.match(html, /do not represent actual delivery\s+performance/);
  assert.doesNotMatch(html, /Unit price[\s\S]*TWD 0\.00/);
});

test('recorded award appears in the summary for the awarded quotation', () => {
  const comparison = comparisonWithQuote();
  const quotationSummaries = comparison.quotations.map(quotation => ({
    ...quotation,
    isAwarded: quotation.quotationId === '7'
  }));
  const html = render({
    comparison,
    quotationSummaries,
    awardQuotationIncluded: true,
    award: {
      provider_name: 'North Materials',
      quotation_id: 7,
      engagement_id: 1000
    }
  });

  assert.match(html, /Recorded award result/);
  assert.match(html, /<span class="badge text-bg-success">Awarded<\/span>/);
});

test('comparison monetary values use grouped thousands and two decimal places', () => {
  const comparison = buildRfqComparison({
    rfq: {
      rfq_id: '44',
      title: 'Large concrete order',
      status: 'CLOSED',
      response_deadline: '2026-04-03',
      requirement_title: 'Structural materials',
      needed_by: '2026-04-10',
      project_name: 'North project'
    },
    requiredItems: [{
      item_id: '100',
      line_no: 1,
      item_description: 'Concrete',
      required_qty: '10.000',
      unit_code: 'M3'
    }],
    quotationRows: [{
      quotation_id: '7',
      status: 'SUBMITTED',
      verification_status: 'VERIFIED',
      total_amount_twd: '80775.00',
      provider_name: 'North Materials',
      quotation_item_id: '71',
      requirement_item_id: '100',
      offered_quantity: '10.000',
      unit_price_twd: '8077.50',
      subtotal_twd: '80775.00',
      proposed_delivery_date: '2026-04-10',
      item_note: ''
    }]
  });
  const html = render({
    comparison,
    quotationSummaries: comparison.quotations.map(quotation => ({
      ...quotation,
      isAwarded: false
    })),
    awardQuotationIncluded: false,
    canAward: true,
    awardCandidates: [{
      quotationId: '7',
      supplierName: 'North Materials',
      actualTotalTwd: comparison.quotations[0].actualTotalTwd,
      displayTotalTwd: comparison.quotations[0].displayTotalTwd,
      hasDeliveryDelay: false
    }]
  });

  assert.equal(comparison.quotations[0].actualTotalTwd, '80775.00');
  assert.equal(comparison.quotations[0].displayTotalTwd, '80,775.00');
  assert.equal(comparison.matrixItems[0].offers[0].unitPriceTwd, '8077.50');
  assert.equal(comparison.matrixItems[0].offers[0].displayUnitPriceTwd, '8,077.50');
  assert.equal(comparison.matrixItems[0].offers[0].subtotalTwd, '80775.00');
  assert.equal(comparison.matrixItems[0].offers[0].displaySubtotalTwd, '80,775.00');
  assert.match(html, />80,775\.00<\/td>/);
  assert.match(html, />8,077\.50<\/td>/);
  assert.match(html, /Verified total: TWD 80,775\.00/);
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
