const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

const layoutSource = fs.readFileSync(
  path.join(__dirname, '..', 'views', 'layouts', 'main.handlebars'),
  'utf8'
);
const dashboardSource = fs.readFileSync(
  path.join(__dirname, '..', 'views', 'contractor-dashboard.handlebars'),
  'utf8'
);
const renderLayout = Handlebars.compile(layoutSource);

function renderNavigation(roleFlags) {
  return renderLayout({
    contractorAuthenticated: true,
    contractorIsProcurementOfficer: roleFlags.procurementOfficer,
    contractorIsProjectManager: roleFlags.projectManager,
    landingPage: false,
    body: ''
  });
}

test('Project Manager navigation excludes Procurement Officer pages', () => {
  const html = renderNavigation({
    procurementOfficer: false,
    projectManager: true
  });

  assert.match(html, /href="\/quotations">Quotations<\/a>/);
  assert.match(html, /action="\/contractor\/logout"/);
  assert.match(html, /class="navbar-brand procuone-brand mb-0" href="\/"/);
  for (const route of [
    '/contractor/dashboard',
    '/resources',
    '/suppliers',
    '/rfqs',
    '/requirements'
  ]) {
    assert.doesNotMatch(html, new RegExp(`href="${route}"`));
  }
});

test('Procurement Officer navigation follows the procurement workflow order', () => {
  const html = renderNavigation({
    procurementOfficer: true,
    projectManager: false
  });

  const orderedNavigationItems = [
    '/contractor/dashboard',
    '/resources',
    '/suppliers',
    '/requirements',
    '/rfqs',
    '/quotations'
  ];
  let previousIndex = -1;
  for (const route of orderedNavigationItems) {
    const index = html.indexOf(`href="${route}"`);
    assert.notEqual(index, -1, `Expected navigation link for ${route}`);
    assert.ok(index > previousIndex, `Expected ${route} in navigation order`);
    previousIndex = index;
  }
  assert.match(html, /href="\/requirements">Procurement Requirements<\/a>/);
  assert.match(html, /href="\/rfqs">RFQs<\/a>/);
  assert.match(html, /href="\/quotations">Quotations<\/a>/);
  const logoutIndex = html.indexOf('action="/contractor/logout"');
  assert.ok(logoutIndex > previousIndex, 'Expected Log out after Quotations');
  assert.doesNotMatch(html, /Draft RFQs|Draft Quotations/);
});

test('dual-role navigation has no duplicate quotation link', () => {
  const html = renderNavigation({
    procurementOfficer: true,
    projectManager: true
  });

  assert.equal((html.match(/href="\/quotations"/g) || []).length, 1);
  assert.match(html, /href="\/quotations">Quotations<\/a>/);
});

test('contractor dashboard identifies implemented MVP modules and future limits', () => {
  for (const [moduleName, description] of [
    ['Resource Sourcing', 'Manage construction resources and identify registered suppliers.'],
    ['Procurement Requirements', 'Define project requirements, quantities, and needed-by dates.'],
    ['Request for Quotation', 'Prepare and issue RFQs to selected suppliers.'],
    ['Quotation Evaluation', 'Review, verify, and compare supplier quotations.'],
    ['Supplier Award', 'Authorize supplier selection and record procurement engagements.'],
    [
      'Procurement Interaction Evaluation',
      'Evaluate supplier responsiveness, quotation quality, and communication.'
    ]
  ]) {
    assert.match(dashboardSource, new RegExp(moduleName));
    assert.match(dashboardSource, new RegExp(description));
  }
  assert.equal((dashboardSource.match(/>Implemented MVP</g) || []).length, 6);
  assert.match(
    dashboardSource,
    /Fulfillment tracking, actual delivery performance, and material quality evaluation remain future capabilities\./
  );
  assert.doesNotMatch(
    dashboardSource,
    /Draft module|Planned|Not yet implemented|Supplier Performance/
  );

  const quickAccessSection = dashboardSource.slice(
    dashboardSource.indexOf('<section aria-labelledby="quick-access-title">')
  );
  const quickAccessLabels = [
    'Resource Master',
    'Supplier Registry',
    'Procurement Requirements',
    'RFQs',
    'Quotations'
  ];
  let previousIndex = quickAccessSection.indexOf('Quick Access');
  for (const label of quickAccessLabels) {
    const index = quickAccessSection.indexOf(`>${label}</a>`, previousIndex);
    assert.notEqual(index, -1, `Expected Quick Access button for ${label}`);
    assert.ok(index > previousIndex, `Expected ${label} in Quick Access order`);
    previousIndex = index;
  }
  assert.doesNotMatch(quickAccessSection, /href="\/contractor\/dashboard"|>Log out<\/a>/);
});
