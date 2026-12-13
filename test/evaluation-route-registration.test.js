const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
).replace(/\r\n/g, '\n');

function routeBody(method, route) {
  const marker = `app.${method}(\n  '${route}'`;
  const start = appSource.indexOf(marker);
  assert.notEqual(start, -1, `${method} ${route} must be registered`);
  const end = appSource.indexOf('\napp.', start + marker.length);
  return appSource.slice(start, end === -1 ? appSource.length : end);
}

test('evaluation form and submission routes require contractor authentication', () => {
  const getRoute = routeBody(
    'get',
    '/engagements/:engagementId/evaluation/new'
  );
  const postRoute = routeBody(
    'post',
    '/engagements/:engagementId/evaluation'
  );

  assert.match(getRoute, /contractorAuth\.requireContractor/);
  assert.match(getRoute, /getEvaluationContext\(db,/);
  assert.match(getRoute, /readEngagementEvaluation\(db,/);
  assert.match(postRoute, /contractorAuth\.requireContractor/);
  assert.match(postRoute, /createProcurementInteractionEvaluation\(db,/);
  assert.match(postRoute, /evaluationType: body\.evaluation_type/);
});

test('supplier registry remains Procurement-Officer-only with no PM bypass', () => {
  const registryGuard = appSource.slice(
    appSource.indexOf("app.use(['/suppliers', '/resources']"),
    appSource.indexOf("app.use('/requirements'")
  );
  assert.match(registryGuard, /PROJECT_ROLE_CODES\.PROCUREMENT_OFFICER/);
  assert.doesNotMatch(registryGuard, /PROJECT_ROLE_CODES\.PROJECT_MANAGER/);
  assert.match(
    appSource,
    /app\.get\('\/suppliers\/:id',[\s\S]*?listSupplierEvaluationHistory/
  );
  assert.doesNotMatch(appSource, /\/supplier[^'"]*evaluation/);
});

test('comparison page reads the award evaluation and only enables an assigned PM to create one', () => {
  const comparisonRoute = appSource.slice(
    appSource.indexOf("app.get('/rfqs/:id/comparison'"),
    appSource.indexOf("app.get(\n  '/engagements/:engagementId/evaluation/new'")
  );
  assert.match(comparisonRoute, /readEngagementEvaluation\(db,/);
  assert.match(comparisonRoute, /assignedProjectManager/);
  assert.match(comparisonRoute, /award && !evaluation && assignedProjectManager/);
});
