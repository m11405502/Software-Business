const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');

const readView = filename => fs.readFileSync(
  path.join(__dirname, '..', 'views', filename),
  'utf8'
);
const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
).replace(/\r\n/g, '\n');
const renderLayout = Handlebars.compile(readView('layouts/main.handlebars'));
const renderLanding = Handlebars.compile(readView('landing.handlebars'));

test('homepage keeps both workspace login buttons in cards, not the navbar', () => {
  const homepage = renderLayout({
    landingPage: true,
    body: renderLanding({})
  });
  const navbar = homepage.slice(
    homepage.indexOf('<nav'),
    homepage.indexOf('</nav>') + '</nav>'.length
  );

  assert.doesNotMatch(navbar, /href="\/supplier\/login"/);
  assert.match(homepage, /href="\/contractor\/login"[^>]*>[\s\S]*?Contractor Login/);
  assert.match(homepage, /href="\/supplier\/login"[\s\S]*?Supplier Login/);
  assert.equal((homepage.match(/href="\/supplier\/login"/g) || []).length, 1);
  assert.doesNotMatch(homepage, /Contractor login and Supplier login are both available/);
});

test('Contractor Login retains its supplier login navigation link', () => {
  const routeStart = appSource.indexOf("app.get('/contractor/login'");
  const routeEnd = appSource.indexOf("\n});", routeStart);
  assert.ok(routeStart >= 0);
  assert.ok(routeEnd > routeStart);
  assert.match(
    appSource.slice(routeStart, routeEnd),
    /showLandingSupplierLogin:\s*true/
  );

  const html = renderLayout({
    landingPage: true,
    showLandingSupplierLogin: true,
    body: ''
  });
  const navbar = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
  assert.match(navbar, /href="\/supplier\/login">Supplier Login<\/a>/);
});

test('homepage capabilities describe implemented MVP functions and name future limits', () => {
  const html = renderLanding({});

  assert.match(
    html,
    /Explore the core procurement capabilities available in the current ProcuOne MVP\./
  );
  for (const description of [
    'Manage construction resources and identify registered suppliers.',
    'Define project requirements and issue RFQs to selected suppliers.',
    'Receive supplier quotations and review them against project needs.',
    'Evaluate supplier responsiveness, quotation quality, and communication.'
  ]) {
    assert.ok(html.includes(description), `Expected capability description: ${description}`);
  }
  assert.match(
    html,
    /Fulfillment tracking, actual delivery performance, and material quality evaluation remain future capabilities\./
  );
  assert.doesNotMatch(html, /These are intended ProcuOne capabilities and are being developed/);
});
