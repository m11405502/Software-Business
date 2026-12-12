const crypto = require('crypto');
const {
  isSupportedHash,
  performDummyVerification,
  verifyPassword
} = require('./password-hash');

const SESSION_COOKIE = 'contractor.sid';
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;
const sessions = new Map();

function parseCookies(header) {
  const cookies = new Map();
  for (const part of (header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) cookies.set(name, value);
  }
  return cookies;
}

function cookieOptions(req, maxAge) {
  return [
    `${SESSION_COOKIE}=`,
    `Path=/`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
    ...(process.env.NODE_ENV === 'production' ? ['Secure'] : [])
  ];
}

function setSessionCookie(req, res, token) {
  const maxAge = Math.floor(SESSION_LIFETIME_MS / 1000);
  const options = cookieOptions(req, maxAge);
  options[0] = `${SESSION_COOKIE}=${token}`;
  res.setHeader('Set-Cookie', options.join('; '));
}

function clearSessionCookie(req, res) {
  const options = cookieOptions(req, 0);
  res.setHeader('Set-Cookie', options.join('; '));
}

async function findContractorContexts(db, userId, context = {}) {
  const [rows] = await db.execute(
    `SELECT DISTINCT cm.membership_id, cm.company_id, c.company_name
     FROM company_memberships cm
     JOIN companies c ON c.company_id = cm.company_id
     JOIN project_assignments pa ON pa.membership_id = cm.membership_id
     JOIN projects p ON p.project_id = pa.project_id
                    AND p.company_id = cm.company_id
     JOIN roles r ON r.role_id = pa.role_id
     WHERE cm.user_id = ?
       AND cm.status = 'ACTIVE'
       AND c.status = 'ACTIVE'
       AND p.status = 'ACTIVE'
       AND r.role_code = 'PROCUREMENT_OFFICER'
       AND r.scope = 'PROJECT'
       ${context.membershipId === undefined ? '' : 'AND cm.membership_id = ?'}
       ${context.companyId === undefined ? '' : 'AND cm.company_id = ?'}
     ORDER BY cm.company_id, cm.membership_id`,
    [
      userId,
      ...(context.membershipId === undefined ? [] : [context.membershipId]),
      ...(context.companyId === undefined ? [] : [context.companyId])
    ]
  );
  return rows;
}

function createContractorAuth(db) {
  async function login(req, res) {
    const email = typeof req.body.email === 'string'
      ? req.body.email.trim().toLowerCase()
      : '';
    const password = typeof req.body.password === 'string'
      ? req.body.password
      : '';

    if (!email || email.length > 255 || !password ||
        Buffer.byteLength(password, 'utf8') > 1024) {
      await performDummyVerification(password);
      return res.status(400).render('contractor-login', {
        loginError: true
      });
    }

    try {
      const [users] = await db.execute(
        `SELECT user_id, password_hash
         FROM users
         WHERE email = ?
         LIMIT 1`,
        [email]
      );
      const user = users[0];
      const supportedHash = user && isSupportedHash(user.password_hash);
      const passwordMatches = supportedHash
        ? await verifyPassword(password, user.password_hash)
        : false;

      if (!supportedHash) await performDummyVerification(password);
      if (!user || !passwordMatches) {
        return res.status(401).render('contractor-login', {
          loginError: true
        });
      }

      const contexts = await findContractorContexts(db, user.user_id);
      if (contexts.length !== 1) {
        return res.status(401).render('contractor-login', {
          loginError: true
        });
      }

      const now = Date.now();
      for (const [token, session] of sessions) {
        if (session.expiresAt <= now) sessions.delete(token);
      }
      if (sessions.size >= MAX_SESSIONS) {
        return res.status(503).render('contractor-login', {
          loginUnavailable: true
        });
      }

      const token = crypto.randomBytes(32).toString('hex');
      const context = contexts[0];
      sessions.set(token, {
        userId: user.user_id,
        membershipId: context.membership_id,
        companyId: context.company_id,
        expiresAt: now + SESSION_LIFETIME_MS
      });
      setSessionCookie(req, res, token);
      return res.redirect(303, '/contractor/dashboard');
    } catch (error) {
      console.error('Contractor login error:', error.code || error.name);
      return res.status(500).render('contractor-login', {
        loginUnavailable: true
      });
    }
  }

  async function requireContractor(req, res, next) {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    const session = token && /^[a-f0-9]{64}$/.test(token)
      ? sessions.get(token)
      : undefined;

    if (!session || session.expiresAt <= Date.now()) {
      if (token) sessions.delete(token);
      clearSessionCookie(req, res);
      return res.redirect(303, '/contractor/login');
    }

    try {
      const contexts = await findContractorContexts(db, session.userId, {
        membershipId: session.membershipId,
        companyId: session.companyId
      });
      if (contexts.length !== 1) {
        sessions.delete(token);
        clearSessionCookie(req, res);
        return res.redirect(303, '/contractor/login');
      }

      req.contractor = {
        userId: session.userId,
        membershipId: session.membershipId,
        companyId: session.companyId,
        companyName: contexts[0].company_name
      };
      res.locals.contractor = req.contractor;
      res.locals.contractorAuthenticated = true;
      res.setHeader('Cache-Control', 'no-store');
      return next();
    } catch (error) {
      console.error('Contractor session authorization error:',
        error.code || error.name);
      return res.status(500).send('Could not verify contractor access.');
    }
  }

  async function hasProjectAccess(contractor, projectId) {
    if (!Number.isSafeInteger(Number(projectId)) || Number(projectId) < 1) {
      return false;
    }
    const [rows] = await db.execute(
      `SELECT 1
       FROM projects p
       JOIN project_assignments pa ON pa.project_id = p.project_id
       JOIN company_memberships cm
         ON cm.membership_id = pa.membership_id
        AND cm.company_id = p.company_id
       JOIN roles r ON r.role_id = pa.role_id
       WHERE p.project_id = ?
         AND p.company_id = ?
         AND p.status = 'ACTIVE'
         AND cm.membership_id = ?
         AND cm.user_id = ?
         AND cm.status = 'ACTIVE'
         AND r.role_code = 'PROCUREMENT_OFFICER'
         AND r.scope = 'PROJECT'
       LIMIT 1`,
      [
        projectId,
        contractor.companyId,
        contractor.membershipId,
        contractor.userId
      ]
    );
    return rows.length === 1;
  }

  async function logout(req, res) {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (token) sessions.delete(token);
    clearSessionCookie(req, res);
    return res.redirect(303, '/');
  }

  return { hasProjectAccess, login, logout, requireContractor };
}

module.exports = { createContractorAuth };
