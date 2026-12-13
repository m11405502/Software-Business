const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const database = path.join(__dirname, '..', 'database');
const migration = fs.readFileSync(
  path.join(database, '010_engagements.sql'),
  'utf8'
);
const rfqSchema = fs.readFileSync(
  path.join(database, '004_draft_rfq_quotations.sql'),
  'utf8'
);
const assignmentSchema = fs.readFileSync(
  path.join(database, '003_procurement_requirements.sql'),
  'utf8'
);

test('engagement migration is selected-database scoped and matches FK types', () => {
  assert.doesNotMatch(migration, /\bUSE\s+/i);
  assert.match(rfqSchema, /rfq_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY/);
  assert.match(
    rfqSchema,
    /quotation_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY/
  );
  assert.match(
    assignmentSchema,
    /assignment_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY/
  );
  assert.match(migration, /rfq_id BIGINT UNSIGNED NOT NULL/);
  assert.match(migration, /quotation_id BIGINT UNSIGNED NOT NULL/);
  assert.match(migration, /awarded_by_assignment_id BIGINT UNSIGNED NOT NULL/);
  assert.match(
    migration,
    /GENERATED ALWAYS AS \([\s\S]*?CASE WHEN status = 'ACTIVE' THEN rfq_id ELSE NULL END[\s\S]*?\) STORED/
  );
  assert.match(migration, /UNIQUE KEY uq_engagement_active_rfq/);
  assert.match(migration, /UNIQUE KEY uq_engagement_quotation/);
});
