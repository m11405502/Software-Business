const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

function render(file, context) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'views', file),
    'utf8'
  );
  return Handlebars.compile(source)(context);
}

const comparison = {
  rfq: { rfq_id: 44, title: 'Concrete', status: 'AWARDED' },
  is_historical: true,
  modeLabel: 'Historical comparison',
  responseDeadlineSpecified: true,
  neededBySpecified: true,
  verifiedQuotationCount: 1,
  hasQuotations: true,
  comparisonIssues: [],
  matrixItems: []
};

const award = {
  provider_name: 'Supplier 71',
  quotation_id: 12,
  engagement_id: 1000,
  awarded_at: '2026-04-01 10:00:00',
  awarded_by_assignment_id: 91
};

test('award page links a PM to a procurement-interaction form and shows saved evaluation', () => {
  const formLink = render('rfq-comparison.handlebars', {
    comparison,
    award,
    canAward: false,
    canEvaluate: true
  });
  assert.match(formLink, /Rate procurement interaction/);
  assert.match(formLink, /\/engagements\/1000\/evaluation\/new/);
  assert.match(formLink, /not fulfillment,[\s\r\n]+delivery, or material quality/);

  const saved = render('rfq-comparison.handlebars', {
    comparison,
    award,
    canAward: false,
    canEvaluate: false,
    evaluation: {
      overall_rating: '4.00',
      responsiveness_score: 4,
      quotation_quality_score: 5,
      communication_score: 3,
      evaluated_at: '2026-04-02 10:00:00',
      comments: '<private contractor comment>'
    }
  });
  assert.match(saved, /Overall rating: <strong>4\.00 \/ 5<\/strong>/);
  assert.match(saved, /Responsiveness/);
  assert.match(saved, /Quotation Quality/);
  assert.match(saved, /Communication/);
  assert.match(saved, /&lt;private contractor comment&gt;/);
  assert.doesNotMatch(saved, /Rate procurement interaction/);
});

test('evaluation form requires all three 1-to-5 scores and limits optional comments', () => {
  const html = render('evaluation-new.handlebars', {
    engagement: {
      engagement_id: 1000,
      rfq_id: 44,
      provider_name: 'Supplier 71',
      rfq_title: 'RFQ 44',
      requirement_title: 'Concrete'
    }
  });
  assert.match(html, /name="evaluation_type"[\s\S]*value="PROCUREMENT_INTERACTION"/);
  assert.match(
    html,
    /Rating scale: 1 = Very Poor, 5 = Excellent\./
  );
  for (const criterion of [
    'RESPONSIVENESS',
    'QUOTATION_QUALITY',
    'COMMUNICATION'
  ]) {
    const select = html.match(
      new RegExp(`<select[^>]*name="${criterion}"[^>]*>([\\s\\S]*?)<\\/select>`)
    );
    assert.ok(select, `${criterion} dropdown must be present`);
    for (const [value, label] of [
      ['1', 'Very Poor'],
      ['2', 'Poor'],
      ['3', 'Fair'],
      ['4', 'Good'],
      ['5', 'Excellent']
    ]) {
      assert.match(
        select[1],
        new RegExp(`<option value="${value}">${value} – ${label}<\\/option>`)
      );
    }
    assert.match(html, new RegExp(`name="${criterion}"\\s+required`));
  }
  assert.equal((html.match(/<option value="[1-5]">[1-5] – /g) || []).length, 15);
  assert.match(html, /name="comments"[\s\S]*maxlength="2000"/);
  assert.match(html, /Do not use this form to assess[\s\S]*fulfillment, delivery performance, or material quality/);
});

test('Supplier Registry Detail renders company-scoped contractor-only history', () => {
  const html = render('supplier-detail.handlebars', {
    provider: { provider_id: 71, provider_name: 'Supplier 71' },
    categories: [],
    suppliedResources: [],
    contacts: [],
    evaluationHistory: [{
      requirement_title: 'Concrete requirement',
      rfq_title: 'RFQ 44',
      project_name: 'North Project',
      rfq_id: 44,
      engagement_id: 1000,
      evaluated_at: '2026-04-02 10:00:00',
      overall_rating: '4.00',
      responsiveness_score: 4,
      quotation_quality_score: 5,
      communication_score: 3,
      comments: '<internal note>'
    }]
  });
  assert.match(html, /Procurement Interaction Rating History/);
  assert.match(html, /Confidential contractor-only reviews/);
  assert.match(html, /North Project/);
  assert.match(html, /&lt;internal note&gt;/);
  assert.doesNotMatch(html, /<internal note>/);
});

test('Supplier-facing templates do not expose evaluation scores or comments', () => {
  const views = ['rfq-detail.handlebars', 'rfq-new.handlebars'];
  for (const file of views) {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'views', file),
      'utf8'
    );
    assert.doesNotMatch(source, /evaluationHistory|overall_rating|evaluation_scores/i);
  }
});
