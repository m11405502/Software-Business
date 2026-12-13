const crypto = require('crypto');

const SUPPLIER_COOKIE_NAME = 'supplier_session';

function createSupplierAuth({ db, sessionSecret, hashPassword, verifyPassword, cookieSecure = false }) {
  if (!db) throw new Error('createSupplierAuth requires db');
  if (!sessionSecret) throw new Error('createSupplierAuth requires sessionSecret');
  if (typeof verifyPassword !== 'function') {
    throw new Error('createSupplierAuth requires verifyPassword');
  }

  const signPayload = (encodedPayload) => {
    return crypto
      .createHmac('sha256', sessionSecret)
      .update(encodedPayload)
      .digest('base64url');
  };

  const encodeToken = (payloadObj) => {
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = signPayload(encoded);
    return `${encoded}.${sig}`;
  };

  const decodeToken = (token) => {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;

    const expectedSig = signPayload(encoded);
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!parsed || typeof parsed.providerId !== 'number' || typeof parsed.exp !== 'number') {
        return null;
      }
      if (Date.now() > parsed.exp) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const parseCookies = (req) => {
    const header = req.headers?.cookie || '';
    return header.split(';').reduce((acc, part) => {
      const idx = part.indexOf('=');
      if (idx === -1) return acc;
      const key = part.slice(0, idx).trim();
      const val = decodeURIComponent(part.slice(idx + 1).trim());
      acc[key] = val;
      return acc;
    }, {});
  };

  const setSessionCookie = (res, payload) => {
    const token = encodeToken(payload);
    res.cookie(SUPPLIER_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure,
      maxAge: 1000 * 60 * 60 * 12
    });
  };

  const clearSessionCookie = (res) => {
    res.clearCookie(SUPPLIER_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure
    });
  };

  const attachSupplier = async (req, res, next) => {
    try {
      const cookies = parseCookies(req);
      const token = cookies[SUPPLIER_COOKIE_NAME];
      const session = decodeToken(token);
      if (!session) {
        req.supplier = null;
        return next();
      }

      const [rows] = await db.execute(
        `SELECT provider_id, provider_name, login_email, is_active
         FROM providers
         WHERE provider_id = ?
         LIMIT 1`,
        [session.providerId]
      );

      if (rows.length === 0 || Number(rows[0].is_active) !== 1) {
        clearSessionCookie(res);
        req.supplier = null;
        return next();
      }

      req.supplier = {
        providerId: Number(rows[0].provider_id),
        providerName: rows[0].provider_name,
        loginEmail: rows[0].login_email
      };
      return next();
    } catch (err) {
      console.error('Attach supplier error:', err.code || err.message);
      req.supplier = null;
      return next();
    }
  };

  const requireSupplier = (req, res, next) => {
    if (!req.supplier || !req.supplier.providerId) {
      return res.redirect(303, '/supplier/login');
    }
    return next();
  };

  const mountAuthRoutes = (app) => {
    app.get('/supplier/login', (req, res) => {
      if (req.supplier) {
        return res.redirect(303, '/supplier/rfqs');
      }
      return res.render('supplier-login', { error: null });
    });

    app.post('/supplier/login', async (req, res) => {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');

      if (!email || !password) {
        return res.status(400).render('supplier-login', {
          error: 'Please enter both email and password.'
        });
      }

      try {
        const [rows] = await db.execute(
          `SELECT provider_id, provider_name, login_email, password_hash, is_active
           FROM providers
           WHERE LOWER(login_email) = ?
           LIMIT 1`,
          [email]
        );

        if (rows.length === 0 || Number(rows[0].is_active) !== 1 || !rows[0].password_hash) {
          return res.status(401).render('supplier-login', {
            error: 'Invalid supplier credentials.'
          });
        }

        const ok = await verifyPassword(password, rows[0].password_hash);
        if (!ok) {
          return res.status(401).render('supplier-login', {
            error: 'Invalid supplier credentials.'
          });
        }

        setSessionCookie(res, {
          providerId: Number(rows[0].provider_id),
          exp: Date.now() + 1000 * 60 * 60 * 12
        });

        return res.redirect(303, '/supplier/rfqs');
      } catch (err) {
        console.error('Supplier login error:', err.code || err.message);
        return res.status(500).render('supplier-login', {
          error: 'Could not sign in right now.'
        });
      }
    });

    app.post('/supplier/logout', (req, res) => {
      clearSessionCookie(res);
      return res.redirect(303, '/supplier/login');
    });
  };

  return {
    attachSupplier,
    requireSupplier,
    mountAuthRoutes,
  };
}

module.exports = { createSupplierAuth };