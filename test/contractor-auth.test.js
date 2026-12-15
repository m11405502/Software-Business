const test = require('node:test');
const assert = require('node:assert/strict');
const { createContractorAuth } = require('../contractor-auth');
const { hashPassword } = require('../password-hash');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

function contractorDb(assignedRoles) {
  return {
    async execute(sql, params) {
      if (sql.includes('FROM users')) {
        return [[{
          user_id: 42,
          password_hash: this.passwordHash
        }]];
      }
      if (sql.includes('SELECT DISTINCT cm.membership_id')) {
        assert.match(sql, /r\.role_code IN \(\?, \?\)/);
        assert.deepEqual(params.slice(1, 3), [
          PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
          PROJECT_ROLE_CODES.PROJECT_MANAGER
        ]);
        return assignedRoles.size
          ? [[{
            membership_id: 7,
            company_id: 3,
            company_name: 'Isolated Test Company'
          }]]
          : [[]];
      }

      assert.match(sql, /WHERE p\.company_id = \?/);
      const requestedRoles = params.slice(3);
      return [assignedRoles.has(requestedRoles[0])
        ? [{ project_id: 12 }]
        : []];
    }
  };
}

function responseStub() {
  return {
    headers: {},
    locals: {},
    statusCode: 200,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    render(view, data) {
      this.rendered = { view, data };
      return this;
    },
    redirect(code, location) {
      this.redirected = { code, location };
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  };
}

test('contractor login creates a session and logout invalidates it', async () => {
  const passwordHash = await hashPassword('isolated-local-password');
  const db = contractorDb(new Set([
    PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
  ]));
  db.passwordHash = passwordHash;
  const auth = createContractorAuth(db);
  const loginResponse = responseStub();

  await auth.login({
    body: {
      email: 'contractor@example.test',
      password: 'isolated-local-password'
    },
    headers: {}
  }, loginResponse);

  assert.deepEqual(loginResponse.redirected, {
    code: 303,
    location: '/contractor/dashboard'
  });
  const cookie = loginResponse.headers['Set-Cookie'];
  assert.match(cookie, /^contractor\.sid=[a-f0-9]{64};/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const token = /^contractor\.sid=([a-f0-9]{64})/.exec(cookie)[1];

  let continued = false;
  const authenticatedRequest = {
    headers: { cookie: `contractor.sid=${token}` }
  };
  const sessionResponse = responseStub();
  await auth.requireContractor(
    authenticatedRequest,
    sessionResponse,
    () => {
      continued = true;
    }
  );
  assert.equal(continued, true, JSON.stringify({
    redirect: sessionResponse.redirected,
    statusCode: sessionResponse.statusCode,
    body: sessionResponse.body
  }));
  assert.equal(authenticatedRequest.contractor.companyId, 3);
  assert.equal(authenticatedRequest.contractor.membershipId, 7);
  assert.equal(sessionResponse.locals.contractorIsProcurementOfficer, true);
  assert.equal(sessionResponse.locals.contractorIsProjectManager, false);

  const logoutResponse = responseStub();
  await auth.logout({
    headers: { cookie: `contractor.sid=${token}` }
  }, logoutResponse);
  assert.deepEqual(logoutResponse.redirected, { code: 303, location: '/' });

  const afterLogoutResponse = responseStub();
  await auth.requireContractor(
    { headers: { cookie: `contractor.sid=${token}` } },
    afterLogoutResponse,
    () => assert.fail('A logged-out session must not be accepted.')
  );
  assert.deepEqual(afterLogoutResponse.redirected, {
    code: 303,
    location: '/contractor/login'
  });
});

test('contractor login redirects by assigned project roles', async t => {
  const passwordHash = await hashPassword('isolated-local-password');
  const cases = [
    {
      name: 'Procurement Officer',
      roles: [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER],
      location: '/contractor/dashboard',
      procurementOfficer: true,
      projectManager: false
    },
    {
      name: 'Project Manager only',
      roles: [PROJECT_ROLE_CODES.PROJECT_MANAGER],
      location: '/project-manager/dashboard',
      procurementOfficer: false,
      projectManager: true
    },
    {
      name: 'dual-role user defaults to Procurement Officer',
      roles: [
        PROJECT_ROLE_CODES.PROJECT_MANAGER,
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
      ],
      location: '/contractor/dashboard',
      procurementOfficer: true,
      projectManager: true
    }
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const db = contractorDb(new Set(scenario.roles));
      db.passwordHash = passwordHash;
      const auth = createContractorAuth(db);
      const response = responseStub();

      await auth.login({
        body: {
          email: 'contractor@example.test',
          password: 'isolated-local-password'
        },
        headers: {}
      }, response);

      assert.deepEqual(response.redirected, {
        code: 303,
        location: scenario.location
      });

      const token = /^contractor\.sid=([a-f0-9]{64})/.exec(
        response.headers['Set-Cookie']
      )[1];
      const sessionResponse = responseStub();
      await auth.requireContractor(
        { headers: { cookie: `contractor.sid=${token}` } },
        sessionResponse,
        () => {}
      );
      assert.equal(
        sessionResponse.locals.contractorIsProcurementOfficer,
        scenario.procurementOfficer
      );
      assert.equal(
        sessionResponse.locals.contractorIsProjectManager,
        scenario.projectManager
      );
    });
  }
});

test('contractor session is invalidated when assigned roles are revoked', async () => {
  const passwordHash = await hashPassword('isolated-local-password');
  const assignedRoles = new Set([
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  ]);
  const db = contractorDb(assignedRoles);
  db.passwordHash = passwordHash;
  const auth = createContractorAuth(db);
  const loginResponse = responseStub();

  await auth.login({
    body: {
      email: 'contractor@example.test',
      password: 'isolated-local-password'
    },
    headers: {}
  }, loginResponse);
  const token = /^contractor\.sid=([a-f0-9]{64})/.exec(
    loginResponse.headers['Set-Cookie']
  )[1];

  assignedRoles.clear();
  const response = responseStub();
  let continued = false;
  await auth.requireContractor(
    { headers: { cookie: `contractor.sid=${token}` } },
    response,
    () => {
      continued = true;
    }
  );

  assert.equal(continued, false);
  assert.deepEqual(response.redirected, {
    code: 303,
    location: '/contractor/login'
  });
  assert.match(response.headers['Set-Cookie'], /Max-Age=0/);
});

test('unsupported legacy hashes cannot create contractor sessions', async () => {
  let contextLookupCalled = false;
  const db = {
    async execute(sql) {
      if (sql.includes('FROM users')) {
        return [[{
          user_id: 42,
          password_hash: 'unsupported-legacy-format'
        }]];
      }
      contextLookupCalled = true;
      return [[]];
    }
  };
  const response = responseStub();

  await createContractorAuth(db).login({
    body: {
      email: 'contractor@example.test',
      password: 'local-only-password'
    },
    headers: {}
  }, response);

  assert.equal(response.statusCode, 401);
  assert.equal(response.rendered.view, 'contractor-login');
  assert.equal(contextLookupCalled, false);
  assert.equal(response.headers['Set-Cookie'], undefined);
});
