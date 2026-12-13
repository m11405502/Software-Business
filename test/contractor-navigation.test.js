const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

const layoutSource = fs.readFileSync(
  path.join(__dirname, '..', 'views', 'layouts', 'main.handlebars'),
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

test('Procurement Officer navigation is preserved, including quotations', () => {
  const html = renderNavigation({
    procurementOfficer: true,
    projectManager: false
  });

  for (const route of [
    '/contractor/dashboard',
    '/resources',
    '/suppliers',
    '/rfqs',
    '/requirements',
    '/quotations'
  ]) {
    assert.match(html, new RegExp(`href="${route}"`));
  }
  assert.match(html, /Draft Quotations/);
  assert.match(html, /action="\/contractor\/logout"/);
});

test('dual-role navigation has no duplicate quotation link', () => {
  const html = renderNavigation({
    procurementOfficer: true,
    projectManager: true
  });

  assert.equal((html.match(/href="\/quotations"/g) || []).length, 1);
  assert.match(html, /Draft Quotations/);
});
