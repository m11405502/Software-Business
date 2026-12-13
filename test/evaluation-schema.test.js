const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '..', 'database', '011_procurement_interaction_evaluations.sql'),
  'utf8'
);

test('evaluation migration is selected-database scoped and type-aware', () => {
  assert.doesNotMatch(migration, /\b(?:CREATE DATABASE|USE)\b/i);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS evaluation_criteria/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS evaluations/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS evaluation_scores/);
  assert.match(
    migration,
    /UNIQUE KEY uq_evaluations_engagement_type\s*\(engagement_id, evaluation_type\)/
  );
  assert.match(migration, /FOREIGN KEY \(engagement_id\)/);
  assert.match(migration, /REFERENCES engagements \(engagement_id\)/);
  assert.match(migration, /REFERENCES project_assignments \(assignment_id\)/);
  assert.match(
    migration,
    /FOREIGN KEY \(evaluation_id, evaluation_type\)[\s\S]*?REFERENCES evaluations \(evaluation_id, evaluation_type\)/
  );
  assert.match(
    migration,
    /FOREIGN KEY \(criterion_id, evaluation_type\)[\s\S]*?REFERENCES evaluation_criteria \(criterion_id, evaluation_type\)/
  );
  assert.match(migration, /CHECK \(score BETWEEN 1 AND 5\)/);
  assert.match(migration, /comments VARCHAR\(2000\) NULL/);
  assert.doesNotMatch(migration, /overall_rating|overall_score/i);
});

test('migration seeds the three procurement interaction criteria', () => {
  for (const [code, label] of [
    ['RESPONSIVENESS', 'Responsiveness'],
    ['QUOTATION_QUALITY', 'Quotation Quality'],
    ['COMMUNICATION', 'Communication']
  ]) {
    assert.match(
      migration,
      new RegExp(`\\('PROCUREMENT_INTERACTION', '${code}', '${label}'\\)`)
    );
  }
  assert.match(migration, /ON DUPLICATE KEY UPDATE/);
});
