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
