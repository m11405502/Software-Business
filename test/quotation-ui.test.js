const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

function renderView(filename, context) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'views', filename),
    'utf8'
  );
  return Handlebars.compile(source)(context);
}

test('quotation details render read-only without contractor mutation controls', () => {
  const html = renderView('quotation-edit.handlebars', {
    quotation: {
      read_only: true,
      quotation_id: 12,
      rfq_id: 44,
      rfq_title: 'RFQ',
      provider_name: 'Supplier',
      status: 'SUBMITTED',
      verification_status: 'PENDING_PM',
      total_amount_twd: '10.00',
      notes: ''
    },
    lineItems: []
  });

  assert.match(html, /Quotation #12/);
  assert.match(html, /PENDING_PM/);
  assert.doesNotMatch(html, /<form|Update Draft|Delete this draft/i);
});

test('only authorized PM view data renders verification controls', () => {
  const quotation = {
    quotation_id: 12,
    rfq_id: 44,
    rfq_title: 'RFQ',
    provider_name: 'Supplier',
    item_count: 1,
    required_item_count: 1,
    coverage_label: 'Complete',
    display_total_twd: '10.00',
    status: 'SUBMITTED',
    status_badge_class: 'bg-primary',
    verification_status: 'PENDING_PM',
    verification_badge_class: 'bg-warning',
    is_pending_pm: true
  };
  const ordinaryView = renderView('quotations.handlebars', {
    quotationGroups: [{
      rfq_id: 44,
      rfq_title: 'RFQ',
      show_comparison_link: false,
      quotations: [{ ...quotation, can_verify: false }]
    }]
  });
  const pmView = renderView('quotations.handlebars', {
    quotationGroups: [{
      rfq_id: 44,
      rfq_title: 'RFQ',
      show_comparison_link: false,
      quotations: [{ ...quotation, can_verify: true }]
    }]
  });

  assert.doesNotMatch(ordinaryView, /name="decision"/);
  assert.match(pmView, /name="decision" value="VERIFIED"/);
  assert.match(pmView, /name="decision" value="REJECTED"/);
  assert.doesNotMatch(pmView, /Award Supplier|Submit Quotation/);
});
