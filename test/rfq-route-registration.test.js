const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
);

test('registers one RFQ send route using the lifecycle service', () => {
  const routePattern = /app\.post\(\s*['"]\/rfqs\/:id\/send['"]/g;
  const routes = [...appSource.matchAll(routePattern)];

  assert.equal(routes.length, 1, 'RFQ send route must be registered exactly once');

  const routeStart = routes[0].index;
  const routeEnd = appSource.indexOf('\napp.', routeStart + routes[0][0].length);
  const routeBody = appSource.slice(routeStart, routeEnd);
  assert.match(routeBody, /await issueRfq\(db,/);
});

test('registers a read-only RFQ comparison route behind project authorization', () => {
  const routePattern = /app\.get\(\s*['"]\/rfqs\/:id\/comparison['"]/g;
  const routes = [...appSource.matchAll(routePattern)];

  assert.equal(
    routes.length,
    1,
    'RFQ comparison route must be registered exactly once'
  );
  const routeStart = routes[0].index;
  const routeEnd = appSource.indexOf('\napp.', routeStart + routes[0][0].length);
  const routeBody = appSource.slice(routeStart, routeEnd);
  assert.match(routeBody, /await readRfqComparison\(db,/);
  assert.match(routeBody, /res\.render\('rfq-comparison'/);
  assert.doesNotMatch(
    routeBody,
    /\b(?:INSERT\s+INTO|UPDATE\s+\w+|DELETE\s+FROM)\b/i
  );

  const rfqGuardStart = appSource.indexOf("app.use('/rfqs',");
  const rfqGuardEnd = appSource.indexOf("\napp.use('/quotations',", rfqGuardStart);
  const rfqGuard = appSource.slice(rfqGuardStart, rfqGuardEnd);
  assert.ok(rfqGuardStart >= 0);
  assert.match(rfqGuard, /authorizeRfqComparison\(/);
  assert.ok(rfqGuardStart < routeStart);
});
