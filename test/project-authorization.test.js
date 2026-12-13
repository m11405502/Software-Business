const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PROJECT_ROLE_CODES,
  hasAnyProjectRole,
  hasAnyAssignedProjectRole,
  hasProjectRole,
  findProjectRoleAssignment
} = require('../project-authorization');

const actor = {
  companyId: 3,
  membershipId: 18,
  userId: 27
};

function makeDb(assignments) {
  const calls = [];
  return {
    calls,
    async execute(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('WHERE p.company_id = ?')) {
        const [companyId, membershipId, userId, ...roleCodes] = params;
        const authorized = assignments.some(assignment =>
          assignment.companyId === companyId &&
          assignment.membershipId === membershipId &&
          assignment.userId === userId &&
          assignment.active &&
          assignment.projectActive &&
          assignment.scope === 'PROJECT' &&
          roleCodes.includes(assignment.roleCode)
        );
        return [authorized ? [{ project_id: 12 }] : []];
      }
      const [projectId, companyId, membershipId, userId, ...roleCodes] = params;
      const authorized = assignments.some(assignment =>
        assignment.projectId === projectId &&
        assignment.companyId === companyId &&
        assignment.membershipId === membershipId &&
        assignment.userId === userId &&
        assignment.active &&
        assignment.projectActive &&
        assignment.scope === 'PROJECT' &&
        roleCodes.includes(assignment.roleCode)
      );
      return [authorized ? [{ project_id: projectId }] : []];
    }
  };
}

test('project authorization denies cross-company and cross-project requests', async () => {
  const db = makeDb([{
    projectId: 12,
    companyId: 3,
    membershipId: 18,
    userId: 27,
    active: true,
    projectActive: true,
    scope: 'PROJECT',
    roleCode: PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
  }]);

  assert.equal(await hasProjectRole(
    db,
    { ...actor, companyId: 99 },
    12,
    PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
  ), false);
  assert.equal(await hasProjectRole(
    db,
    actor,
    99,
    PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
  ), false);
  assert.equal(db.calls.length, 2);
  assert.match(db.calls[0].sql, /cm\.company_id = p\.company_id/);
  assert.match(db.calls[0].sql, /cm\.user_id = \?/);
});

test('Procurement Officer permission does not imply PM verification permission', async () => {
  const db = makeDb([{
    projectId: 12,
    companyId: 3,
    membershipId: 18,
    userId: 27,
    active: true,
    projectActive: true,
    scope: 'PROJECT',
    roleCode: PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
  }]);

  assert.equal(await hasAnyProjectRole(
    db,
    actor,
    12,
    [
      PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
      PROJECT_ROLE_CODES.PROJECT_MANAGER
    ]
  ), true);
  assert.equal(await hasProjectRole(
    db,
    actor,
    12,
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  ), false);
});

test('PM access is project-scoped and can be revalidated with a row lock', async () => {
  const db = makeDb([{
    projectId: 12,
    companyId: 3,
    membershipId: 18,
    userId: 27,
    active: true,
    projectActive: true,
    scope: 'PROJECT',
    roleCode: PROJECT_ROLE_CODES.PROJECT_MANAGER
  }]);

  assert.equal(await hasProjectRole(
    db,
    actor,
    12,
    PROJECT_ROLE_CODES.PROJECT_MANAGER,
    { forUpdate: true }
  ), true);
  assert.match(db.calls[0].sql, /FOR UPDATE$/);
  assert.equal(
    db.calls[0].params[db.calls[0].params.length - 1],
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  );
});

test('resolves the active PM assignment ID without widening role scope', async () => {
  const calls = [];
  const db = {
    async execute(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      return [[{ assignment_id: 81 }]];
    }
  };
  const assignment = await findProjectRoleAssignment(
    db,
    actor,
    12,
    PROJECT_ROLE_CODES.PROJECT_MANAGER,
    { forUpdate: true }
  );

  assert.deepEqual(assignment, { assignment_id: 81 });
  assert.match(calls[0].sql, /cm\.company_id = p\.company_id/);
  assert.match(calls[0].sql, /cm\.status = 'ACTIVE'/);
  assert.match(calls[0].sql, /r\.role_code = \?/);
  assert.match(calls[0].sql, /FOR UPDATE$/);
  assert.equal(
    calls[0].params[calls[0].params.length - 1],
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  );
});

test('PM-only membership cannot use Procurement Officer company-wide routes', async () => {
  const db = makeDb([{
    projectId: 12,
    companyId: 3,
    membershipId: 18,
    userId: 27,
    active: true,
    projectActive: true,
    scope: 'PROJECT',
    roleCode: PROJECT_ROLE_CODES.PROJECT_MANAGER
  }]);

  assert.equal(await hasAnyAssignedProjectRole(
    db,
    actor,
    [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
  ), false);
  assert.equal(await hasAnyAssignedProjectRole(
    db,
    actor,
    [PROJECT_ROLE_CODES.PROJECT_MANAGER]
  ), true);
});

test('contractor draft mutations remain fail-closed without ownership metadata', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'app.js'),
    'utf8'
  );
  const routes = [
    "app.get('/quotations/new',",
    "app.post('/quotations',",
    "app.post('/quotations/:id/update',",
    "app.post('/quotations/:id/delete',",
    "app.post('/quotations/:id/reopen-draft',"
  ];

  for (const route of routes) {
    const start = source.indexOf(route);
    assert.notEqual(start, -1, `${route} must remain explicitly registered`);
    const end = source.indexOf('\napp.', start + route.length);
    const body = source.slice(start, end === -1 ? source.length : end);
    assert.match(body, /status\(403\)/, `${route} must fail closed`);
    assert.doesNotMatch(
      body,
      /\b(?:INSERT\s+INTO|UPDATE\s+\w+|DELETE\s+FROM)\b/i
    );
  }

  assert.match(source, /roleCodes = \[PROJECT_ROLE_CODES\.PROJECT_MANAGER\]/);
  assert.match(
    source,
    /roleCodes = \[\s*PROJECT_ROLE_CODES\.PROCUREMENT_OFFICER,\s*PROJECT_ROLE_CODES\.PROJECT_MANAGER\s*\]/
  );
});
