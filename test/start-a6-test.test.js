const test = require('node:test');
const assert = require('node:assert/strict');
const {
  A6TestLauncherError,
  runA6TestLauncher,
  validateEnvironment,
  validateGrantStatements
} = require('../scripts/start-a6-test');

const validEnvironment = {
  DB_HOST: '127.0.0.1',
  DB_PORT: '3307',
  DB_NAME: 'procuonea6test20261211',
  DB_USER: 'procuone_a6_test',
  DB_PASSWORD: 'mock-only'
};

const validGrants = [
  'GRANT USAGE ON *.* TO `procuone_a6_test`@`172.17.0.1`',
  'GRANT SELECT, INSERT, UPDATE, DELETE ON `procuonea6test20261211`.* TO `procuone_a6_test`@`172.17.0.1`'
];

function makePool({
  selectedDatabase = 'procuonea6test20261211',
  matchedAccount = 'procuone_a6_test@172.17.0.1',
  activeRoles = 'NONE',
  grants = validGrants
} = {}) {
  const calls = [];
  const connection = {
    async execute(sql) {
      calls.push(sql);
      return [[{
        selected_database: selectedDatabase,
        matched_account: matchedAccount,
        active_roles: activeRoles
      }]];
    },
    async query(sql) {
      calls.push(sql);
      return [grants.map(grant => ({ 'grants for account': grant }))];
    },
    release() {
      calls.push('RELEASE');
    }
  };
  const pool = {
    async getConnection() {
      calls.push('GET_CONNECTION');
      return connection;
    },
    async end() {
      calls.push('END_POOL');
    }
  };
  return { pool, calls };
}

async function expectLauncherError(action, code) {
  await assert.rejects(action, error => {
    assert.ok(error instanceof A6TestLauncherError);
    assert.equal(error.code, code);
    return true;
  });
}

test('accepts the exact isolated test environment', () => {
  assert.doesNotThrow(() => validateEnvironment(validEnvironment));
});

test('rejects configuration deviations before loading the database pool', async t => {
  for (const [key, value] of [
    ['DB_HOST', 'localhost'],
    ['DB_PORT', '3306'],
    ['DB_NAME', 'software_business_dev'],
    ['DB_USER', 'another_user'],
    ['DB_PASSWORD', '']
  ]) {
    await t.test(`${key} mismatch`, async () => {
      const env = { ...validEnvironment, [key]: value };
      let poolLoadCount = 0;
      await expectLauncherError(
        runA6TestLauncher({
          env,
          args: ['--preflight'],
          loadDb() {
            poolLoadCount++;
          }
        }),
        'CONFIGURATION_MISMATCH'
      );
      assert.equal(poolLoadCount, 0);
    });
  }
});

test('accepts only global USAGE and the exact target DML privileges', () => {
  assert.doesNotThrow(() => validateGrantStatements(validGrants));
});

test('rejects global, non-target, excess, role, and unresolved grants', async t => {
  const cases = [
    {
      name: 'global SELECT',
      grants: [
        'GRANT USAGE ON *.* TO `u`@`h`',
        'GRANT SELECT ON *.* TO `u`@`h`',
        validGrants[1]
      ],
      code: 'UNEXPECTED_GRANT_SCOPE'
    },
    {
      name: 'another database scope',
      grants: [
        validGrants[0],
        validGrants[1],
        'GRANT SELECT, INSERT ON `software_business_dev`.* TO `u`@`h`'
      ],
      code: 'UNEXPECTED_GRANT_SCOPE'
    },
    {
      name: 'excess target privilege',
      grants: [
        validGrants[0],
        'GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON `procuonea6test20261211`.* TO `u`@`h`'
      ],
      code: 'UNEXPECTED_PRIVILEGE'
    },
    {
      name: 'grant option',
      grants: [
        validGrants[0],
        'GRANT SELECT, INSERT, UPDATE, DELETE ON `procuonea6test20261211`.* TO `u`@`h` WITH GRANT OPTION'
      ],
      code: 'UNEXPECTED_GRANT'
    },
    {
      name: 'role grant',
      grants: [
        validGrants[0],
        validGrants[1],
        'GRANT `write_role`@`%` TO `u`@`h`'
      ],
      code: 'UNKNOWN_GRANT_FORMAT'
    },
    {
      name: 'unrecognized statement',
      grants: ['grant format not recognized'],
      code: 'UNKNOWN_GRANT_FORMAT'
    }
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      assert.throws(
        () => validateGrantStatements(scenario.grants),
        { code: scenario.code }
      );
    });
  }
});

test('preflight verifies through the pool, closes it, and does not start the app', async () => {
  const { pool, calls } = makePool();
  let startCount = 0;
  const result = await runA6TestLauncher({
    env: validEnvironment,
    args: ['--preflight'],
    loadDb: () => pool,
    startApp() {
      startCount++;
    }
  });

  assert.deepEqual(result, { preflightOnly: true });
  assert.equal(calls.some(call => call.includes('SELECT DATABASE()')), true);
  assert.equal(calls.includes('SHOW GRANTS'), true);
  assert.equal(calls.includes('RELEASE'), true);
  assert.equal(calls.includes('END_POOL'), true);
  assert.equal(startCount, 0);
});

test('starts the app only after database, account, role, and grants pass', async () => {
  const { pool, calls } = makePool();
  let startCount = 0;
  const result = await runA6TestLauncher({
    env: validEnvironment,
    loadDb: () => pool,
    startApp() {
      assert.ok(calls.includes('SHOW GRANTS'));
      startCount++;
    }
  });

  assert.deepEqual(result, { preflightOnly: false });
  assert.equal(startCount, 1);
  assert.equal(calls.includes('END_POOL'), false);
});

test('closes the pool and refuses application startup on identity or role mismatch', async t => {
  for (const scenario of [
    {
      name: 'unexpected database',
      options: { selectedDatabase: 'software_business_dev' },
      code: 'DATABASE_MISMATCH'
    },
    {
      name: 'unexpected account',
      options: { matchedAccount: 'other@localhost' },
      code: 'ACCOUNT_MISMATCH'
    },
    {
      name: 'active role',
      options: { activeRoles: 'write_role@localhost' },
      code: 'UNEXPECTED_ROLE'
    }
  ]) {
    await t.test(scenario.name, async () => {
      const { pool, calls } = makePool(scenario.options);
      let startCount = 0;
      await expectLauncherError(
        runA6TestLauncher({
          env: validEnvironment,
          args: ['--preflight'],
          loadDb: () => pool,
          startApp() {
            startCount++;
          }
        }),
        scenario.code
      );
      assert.equal(startCount, 0);
      assert.equal(calls.includes('RELEASE'), true);
      assert.equal(calls.includes('END_POOL'), true);
    });
  }
});

test('closes the pool and refuses application startup when grants are broader', async () => {
  const { pool, calls } = makePool({
    grants: [
      validGrants[0],
      validGrants[1],
      'GRANT SELECT ON *.* TO `u`@`h`'
    ]
  });
  let startCount = 0;

  await expectLauncherError(
    runA6TestLauncher({
      env: validEnvironment,
      args: ['--preflight'],
      loadDb: () => pool,
      startApp() {
        startCount++;
      }
    }),
    'UNEXPECTED_GRANT_SCOPE'
  );

  assert.equal(startCount, 0);
  assert.equal(calls.includes('RELEASE'), true);
  assert.equal(calls.includes('END_POOL'), true);
});
