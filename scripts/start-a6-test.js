const EXPECTED_CONFIGURATION = Object.freeze({
  DB_HOST: '127.0.0.1',
  DB_PORT: '3307',
  DB_NAME: 'procuonea6test20261211',
  DB_USER: 'procuone_a6_test',
  CURRENT_USER: 'procuone_a6_test@172.17.0.1'
});

const REQUIRED_PRIVILEGES = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE'
]);

class A6TestLauncherError extends Error {
  constructor(code) {
    super(code);
    this.name = 'A6TestLauncherError';
    this.code = code;
  }
}

function validateArguments(args) {
  if (!Array.isArray(args)) {
    throw new A6TestLauncherError('INVALID_ARGUMENTS');
  }
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--preflight') return true;
  throw new A6TestLauncherError('INVALID_ARGUMENTS');
}

function validateEnvironment(env) {
  for (const [key, expected] of Object.entries(EXPECTED_CONFIGURATION)) {
    if (key === 'CURRENT_USER') continue;
    if (env[key] !== expected) {
      throw new A6TestLauncherError('CONFIGURATION_MISMATCH');
    }
  }
  if (typeof env.DB_PASSWORD !== 'string' || env.DB_PASSWORD.length === 0) {
    throw new A6TestLauncherError('CONFIGURATION_MISMATCH');
  }
}

function grantStatementFromRow(row) {
  if (typeof row === 'string') return row;
  if (!row || typeof row !== 'object') {
    throw new A6TestLauncherError('UNKNOWN_GRANT_FORMAT');
  }
  const values = Object.values(row);
  if (values.length !== 1 || typeof values[0] !== 'string') {
    throw new A6TestLauncherError('UNKNOWN_GRANT_FORMAT');
  }
  return values[0];
}

function validateGrantStatements(statements) {
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new A6TestLauncherError('GRANTS_MISSING');
  }

  const expectedScope =
    `${EXPECTED_CONFIGURATION.DB_NAME.toLowerCase()}.*`;
  const targetPrivileges = new Set();
  let globalUsageCount = 0;

  for (const statement of statements) {
    if (typeof statement !== 'string' ||
        /WITH\s+GRANT\s+OPTION/i.test(statement)) {
      throw new A6TestLauncherError('UNEXPECTED_GRANT');
    }

    const match = /^GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+/i.exec(statement);
    if (!match) {
      throw new A6TestLauncherError('UNKNOWN_GRANT_FORMAT');
    }

    const privileges = match[1]
      .split(',')
      .map(privilege => privilege.trim().toUpperCase());
    const scope = match[2]
      .replace(/`/g, '')
      .replace(/\s+/g, '')
      .toLowerCase();

    if (scope === '*.*') {
      if (privileges.length === 1 && privileges[0] === 'USAGE') {
        globalUsageCount++;
        continue;
      }
      throw new A6TestLauncherError('UNEXPECTED_GRANT_SCOPE');
    }

    if (scope !== expectedScope) {
      throw new A6TestLauncherError('UNEXPECTED_GRANT_SCOPE');
    }

    for (const privilege of privileges) {
      if (!REQUIRED_PRIVILEGES.has(privilege)) {
        throw new A6TestLauncherError('UNEXPECTED_PRIVILEGE');
      }
      targetPrivileges.add(privilege);
    }
  }

  if (globalUsageCount !== 1 ||
      targetPrivileges.size !== REQUIRED_PRIVILEGES.size ||
      [...REQUIRED_PRIVILEGES].some(
        privilege => !targetPrivileges.has(privilege)
      )) {
    throw new A6TestLauncherError('PRIVILEGE_SET_MISMATCH');
  }
}

async function verifyConnection(connection) {
  const [identityRows] = await connection.execute(
    `SELECT DATABASE() AS selected_database,
            CURRENT_USER() AS matched_account,
            CURRENT_ROLE() AS active_roles`
  );
  const identity = identityRows && identityRows[0];

  if (!identity ||
      identity.selected_database !== EXPECTED_CONFIGURATION.DB_NAME) {
    throw new A6TestLauncherError('DATABASE_MISMATCH');
  }
  if (identity.matched_account !== EXPECTED_CONFIGURATION.CURRENT_USER) {
    throw new A6TestLauncherError('ACCOUNT_MISMATCH');
  }
  if (typeof identity.active_roles !== 'string' ||
      identity.active_roles.trim().toUpperCase() !== 'NONE') {
    throw new A6TestLauncherError('UNEXPECTED_ROLE');
  }

  const [grantRows] = await connection.query('SHOW GRANTS');
  validateGrantStatements(
    Array.isArray(grantRows)
      ? grantRows.map(grantStatementFromRow)
      : []
  );
}

async function runA6TestLauncher({
  env = process.env,
  args = [],
  loadDb = () => require('../db'),
  startApp = () => require('../app')
} = {}) {
  const preflightOnly = validateArguments(args);
  validateEnvironment(env);

  let pool;
  let connection;
  let poolEnded = false;

  try {
    pool = loadDb();
    if (!pool ||
        typeof pool.getConnection !== 'function' ||
        typeof pool.end !== 'function') {
      throw new A6TestLauncherError('DATABASE_POOL_UNAVAILABLE');
    }

    connection = await pool.getConnection();
    try {
      await verifyConnection(connection);
    } finally {
      connection.release();
      connection = null;
    }

    if (preflightOnly) {
      await pool.end();
      poolEnded = true;
      return { preflightOnly: true };
    }

    startApp();
    return { preflightOnly: false };
  } catch (error) {
    if (connection) {
      try {
        connection.release();
      } catch {
        error = new A6TestLauncherError('CONNECTION_RELEASE_FAILED');
      }
    }

    if (pool && !poolEnded) {
      try {
        await pool.end();
        poolEnded = true;
      } catch {
        throw new A6TestLauncherError('POOL_CLOSE_FAILED');
      }
    }

    if (error instanceof A6TestLauncherError) throw error;
    throw new A6TestLauncherError('PREFLIGHT_FAILED');
  }
}

if (require.main === module &&
    process.env.NODE_TEST_CONTEXT === undefined) {
  runA6TestLauncher({ args: process.argv.slice(2) })
    .then(result => {
      if (result.preflightOnly) {
        console.log('Assignment 6 database preflight passed; application not started.');
      }
    })
    .catch(error => {
      const code = error instanceof A6TestLauncherError
        ? error.code
        : 'PREFLIGHT_FAILED';
      console.error(`Assignment 6 test launcher stopped (${code}).`);
      process.exitCode = 1;
    });
}

module.exports = {
  A6TestLauncherError,
  runA6TestLauncher,
  validateArguments,
  validateEnvironment,
  validateGrantStatements,
  verifyConnection
};
