const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
);

test('registers one PM-authorized award route using the lifecycle service', () => {
  const pattern = /app\.post\(\s*['"]\/rfqs\/:id\/award['"]/g;
  const routes = [...appSource.matchAll(pattern)];
  assert.equal(routes.length, 1);

  const start = routes[0].index;
  const end = appSource.indexOf('\napp.', start + routes[0][0].length);
  const body = appSource.slice(start, end);
  assert.match(body, /await awardQuotation\(db,/);
  assert.match(body, /confirmAward: req\.body\.confirm_award === 'yes'/);

  const guardStart = appSource.indexOf("app.use('/rfqs',");
  const guardEnd = appSource.indexOf("\napp.use('/quotations',", guardStart);
  const guard = appSource.slice(guardStart, guardEnd);
  assert.match(guard, /authorizeRfqAward\(/);
  assert.ok(guardStart < start);
});
