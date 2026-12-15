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

  assert.match(html, /href="\/project-manager\/dashboard">Dashboard<\/a>/);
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
  const dashboardIndex = html.indexOf('href="/project-manager/dashboard"');
  const quotationsIndex = html.indexOf('href="/quotations"');
  const logoutIndex = html.indexOf('action="/contractor/logout"');
  assert.ok(dashboardIndex < quotationsIndex);
  assert.ok(quotationsIndex < logoutIndex);
  assert.equal((html.match(/href="\/project-manager\/dashboard"/g) || []).length, 1);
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
  assert.match(html, /href="\/contractor\/dashboard">Dashboard<\/a>/);
  assert.doesNotMatch(html, /href="\/project-manager\/dashboard"/);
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
  assert.equal((dashboardSource.match(/>Implemented MVP</g) || []).length, 0);
  assert.match(dashboardSource, /Overview of the procurement workflow\./);
  assert.equal(
    (dashboardSource.match(/class="dashboard-workflow-step is-current h-100"/g) || []).length,
    6
  );
  assert.equal(
    (dashboardSource.match(/class="h6 fw-bold mb-2"/g) || []).length,
    6
  );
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
