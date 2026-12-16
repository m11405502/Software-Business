const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

function render(context) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'views', 'rfq-comparison.handlebars'),
    'utf8'
  );
  return Handlebars.compile(source)(context);
}

const comparison = {
  rfq: { rfq_id: 44, title: 'Concrete', status: 'CLOSED' },
  modeLabel: 'Final comparison',
  responseDeadlineSpecified: true,
  neededBySpecified: true,
  verifiedQuotationCount: 1,
  hasQuotations: true,
  comparisonIssues: [],
  quotations: [{
    quotationId: '12',
    supplierName: 'Supplier 71',
    actualTotalTwd: '40.00',
    displayTotalTwd: '40.00',
    coverageLabel: 'Complete item coverage',
    quantityLabel: 'Required quantities met',
    scopeLabel: 'Offer scope 1'
  }, {
    quotationId: '13',
    supplierName: 'Supplier 72',
    actualTotalTwd: '45.00',
    displayTotalTwd: '45.00',
    coverageLabel: 'Complete item coverage',
    quantityLabel: 'Required quantities met',
    scopeLabel: 'Offer scope 1'
  }],
  matrixItems: []
};

test('PM comparison includes an accessible explicit single-supplier confirmation', () => {
  const html = render({
    comparison,
    canAward: true,
    awardCandidates: [{
      quotationId: '12',
      supplierName: 'Supplier 71',
      actualTotalTwd: '40.00',
      displayTotalTwd: '40.00',
      hasDeliveryDelay: true
    }]
  });

  assert.match(html, /action="\/rfqs\/44\/award"/);
  assert.match(html, /type="checkbox" name="confirm_award"/);
  assert.match(html, /required/);
  assert.match(html, /single supplier selected for all items/);
  assert.match(html, /does not disqualify the supplier/);
  assert.match(html, /does not rank/);
});

test('non-PM and awarded RFQ views do not render award controls', () => {
  const ordinaryHtml = render({
    comparison,
    canAward: false,
    awardCandidates: [{
      quotationId: '12',
      supplierName: 'Supplier 71',
      actualTotalTwd: '40.00',
      displayTotalTwd: '40.00'
    }]
  });
  assert.doesNotMatch(ordinaryHtml, /confirm_award|Confirm supplier award/);

  const awardedHtml = render({
    comparison: {
      ...comparison,
      rfq: { ...comparison.rfq, status: 'AWARDED' },
      is_historical: true
    },
    quotationSummaries: comparison.quotations.map(quotation => ({
      ...quotation,
      isAwarded: quotation.quotationId === '12'
    })),
    awardQuotationIncluded: true,
    canAward: false,
    awardCandidates: [],
    award: {
      provider_name: 'Supplier 71',
      quotation_id: 12,
      engagement_id: 1000,
      awarded_at: '2026-04-01 10:00:00',
      awarded_by_assignment_id: 91
    }
  });
  assert.match(awardedHtml, /Recorded supplier award/);
  assert.match(awardedHtml, /Supplier 71/);
  assert.match(awardedHtml, /Recorded award result/);
  assert.match(awardedHtml, /<span class="badge text-bg-success">Awarded<\/span>/);
  assert.match(awardedHtml, /<span class="badge text-bg-secondary">Not awarded<\/span>/);
  assert.doesNotMatch(awardedHtml, /confirm_award|Confirm supplier award/);
});
