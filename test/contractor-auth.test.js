const test = require('node:test');
const assert = require('node:assert/strict');
const { createContractorAuth } = require('../contractor-auth');
const { hashPassword } = require('../password-hash');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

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
  const db = {
    async execute(sql, params) {
      if (sql.includes('FROM users')) {
        return [[{
          user_id: 42,
          password_hash: passwordHash
        }]];
      }
      assert.match(sql, /r\.role_code IN \(\?, \?\)/);
      assert.deepEqual(params.slice(1, 3), [
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
        PROJECT_ROLE_CODES.PROJECT_MANAGER
      ]);
      return [[{
        membership_id: 7,
        company_id: 3,
        company_name: 'Isolated Test Company'
      }]];
    }
  };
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
