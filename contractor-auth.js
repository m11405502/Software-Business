const crypto = require('crypto');
const {
  isSupportedHash,
  performDummyVerification,
  verifyPassword
} = require('./password-hash');
const {
  PROJECT_ROLE_CODES,
  hasAnyAssignedProjectRole,
  hasAnyProjectRole,
  hasProjectRole
} = require('./project-authorization');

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
       AND r.role_code IN (?, ?)
       AND r.scope = 'PROJECT'
       ${context.membershipId === undefined ? '' : 'AND cm.membership_id = ?'}
       ${context.companyId === undefined ? '' : 'AND cm.company_id = ?'}
     ORDER BY cm.company_id, cm.membership_id`,
    [
      userId,
      PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
      PROJECT_ROLE_CODES.PROJECT_MANAGER,
      ...(context.membershipId === undefined ? [] : [context.membershipId]),
      ...(context.companyId === undefined ? [] : [context.companyId])
    ]
  );
  return rows;
}

function createContractorAuth(db) {
  async function getAssignedRoleFlags(contractor) {
    const [procurementOfficer, projectManager] = await Promise.all([
      hasAnyAssignedProjectRole(
        db,
        contractor,
        [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
      ),
      hasAnyAssignedProjectRole(
        db,
        contractor,
        [PROJECT_ROLE_CODES.PROJECT_MANAGER]
      )
    ]);
    return { procurementOfficer, projectManager };
  }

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

      const context = contexts[0];
      const roleFlags = await getAssignedRoleFlags({
        userId: user.user_id,
        membershipId: context.membership_id,
        companyId: context.company_id
      });
      if (!roleFlags.procurementOfficer && !roleFlags.projectManager) {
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
      sessions.set(token, {
        userId: user.user_id,
        membershipId: context.membership_id,
        companyId: context.company_id,
        expiresAt: now + SESSION_LIFETIME_MS
      });
      setSessionCookie(req, res, token);
      return res.redirect(
        303,
        roleFlags.procurementOfficer
          ? '/contractor/dashboard'
          : '/project-manager/dashboard'
      );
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

      const contractor = {
        userId: session.userId,
        membershipId: session.membershipId,
        companyId: session.companyId,
        companyName: contexts[0].company_name
      };
      const roleFlags = await getAssignedRoleFlags(contractor);
      if (!roleFlags.procurementOfficer && !roleFlags.projectManager) {
        sessions.delete(token);
        clearSessionCookie(req, res);
        return res.redirect(303, '/contractor/login');
      }

      req.contractor = contractor;
      res.locals.contractor = contractor;
      res.locals.contractorAuthenticated = true;
      res.locals.contractorIsProcurementOfficer =
        roleFlags.procurementOfficer;
      res.locals.contractorIsProjectManager = roleFlags.projectManager;
      res.setHeader('Cache-Control', 'no-store');
      return next();
    } catch (error) {
      console.error('Contractor session authorization error:',
        error.code || error.name);
      return res.status(500).send('Could not verify contractor access.');
    }
  }

  async function hasProjectAccess(contractor, projectId) {
    return hasProjectRole(
      db,
      contractor,
      projectId,
      PROJECT_ROLE_CODES.PROCUREMENT_OFFICER
    );
  }

  async function logout(req, res) {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (token) sessions.delete(token);
    clearSessionCookie(req, res);
    return res.redirect(303, '/');
  }

  return {
    hasAnyAssignedProjectRole: (contractor, roleCodes) =>
      hasAnyAssignedProjectRole(db, contractor, roleCodes),
    hasAnyProjectRole: (contractor, projectId, roleCodes, options) =>
      hasAnyProjectRole(db, contractor, projectId, roleCodes, options),
    hasProjectAccess,
    hasProjectRole: (contractor, projectId, roleCode, options) =>
      hasProjectRole(db, contractor, projectId, roleCode, options),
    login,
    logout,
    requireContractor
  };
}

module.exports = { createContractorAuth };
