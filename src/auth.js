const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, genId } = require('../db');

const SESSION_COOKIE_NAME = 'minty_session';
const SESSION_TTL_DAYS = 14;
const MAX_LOGIN_FAILURES = 5;
const LOCK_WINDOW_MS = 5 * 60 * 1000;

// In-memory rate-limiter keyed by normalized IP
const failedLogins = new Map();

function sha256(val) {
  return crypto.createHash('sha256').update(String(val)).digest('hex');
}

function normalizeIp(rawIp) {
  let ip = String(rawIp || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}

/**
 * Enforces LAN-only access: allows loopback and private RFC1918 IPv4 ranges only.
 */
function isPrivateLanIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === 'localhost') return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // Link-local fallback
  return false;
}

function lanOnlyMiddleware(req, res, next) {
  const clientIp = normalizeIp(req.ip || req.socket?.remoteAddress);
  if (!isPrivateLanIp(clientIp)) {
    return res.status(403).json({ error: 'Access restricted to local area network only.' });
  }
  next();
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function isAuthConfigured() {
  const prof = db.prepare('SELECT auth_password_hash FROM shop_profile WHERE id = 1').get();
  return Boolean(prof && prof.auth_password_hash);
}

function setOwnerCredential(secret, mode = 'PIN') {
  const clean = String(secret || '').trim();
  if (mode === 'PIN') {
    if (!/^\d{4,8}$/.test(clean)) {
      throw new Error('PIN must be 4 to 8 digits.');
    }
  } else if (clean.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  const hash = bcrypt.hashSync(clean, 12);
  db.prepare(`
    UPDATE shop_profile
    SET auth_password_hash = ?, auth_mode = ?, updated_at = datetime('now')
    WHERE id = 1
  `).run(hash, mode === 'PIN' ? 'PIN' : 'PASSWORD');
}

function verifyOwnerCredential(secret) {
  const prof = db.prepare('SELECT auth_password_hash FROM shop_profile WHERE id = 1').get();
  if (!prof || !prof.auth_password_hash) return false;
  return bcrypt.compareSync(String(secret || ''), prof.auth_password_hash);
}

function checkRateLimit(ip) {
  const rec = failedLogins.get(ip);
  if (!rec) return { allowed: true };
  if (Date.now() - rec.firstAttemptAt > LOCK_WINDOW_MS) {
    failedLogins.delete(ip);
    return { allowed: true };
  }
  if (rec.count >= MAX_LOGIN_FAILURES) {
    const retryAfterSec = Math.ceil((LOCK_WINDOW_MS - (Date.now() - rec.firstAttemptAt)) / 1000);
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

function recordLoginFailure(ip) {
  const rec = failedLogins.get(ip);
  if (!rec || Date.now() - rec.firstAttemptAt > LOCK_WINDOW_MS) {
    failedLogins.set(ip, { count: 1, firstAttemptAt: Date.now() });
  } else {
    rec.count += 1;
  }
}

function clearLoginFailures(ip) {
  failedLogins.delete(ip);
}

function createOwnerSession(label = 'Browser Session', ip = '') {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256(rawToken);
  const id = genId('sess');
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 3600 * 1000).toISOString();

  db.prepare(`
    INSERT INTO auth_sessions (id, token_hash, label, ip, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, tokenHash, label, normalizeIp(ip), expiresAt);

  // Clean expired sessions opportunistically
  db.prepare("DELETE FROM auth_sessions WHERE expires_at <= datetime('now')").run();
  return { rawToken, expiresAt, id };
}

function getOwnerSessionFromReq(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE_NAME] || req.headers['x-owner-token'];
  if (!rawToken) return null;
  const hash = sha256(rawToken);
  const row = db.prepare(`
    SELECT * FROM auth_sessions
    WHERE token_hash = ? AND expires_at > ?
  `).get(hash, new Date().toISOString());
  return row || null;
}

function destroyOwnerSession(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (rawToken) {
    db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(rawToken));
  }
}

function getScannerFromToken(rawToken) {
  if (!rawToken) return null;
  const hash = sha256(rawToken);
  const scanner = db.prepare(`
    SELECT * FROM paired_scanners
    WHERE token_hash = ? AND revoked_at IS NULL
  `).get(hash);
  if (scanner) {
    db.prepare("UPDATE paired_scanners SET last_seen = datetime('now') WHERE id = ?").run(scanner.id);
  }
  return scanner || null;
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return req.headers['x-scanner-token'] || null;
}

/**
 * Requires either a valid owner session cookie OR (when allowScanner = true) a valid non-revoked scanner token.
 */
function requireAuth(options = { allowScanner: false }) {
  return (req, res, next) => {
    const ownerSession = getOwnerSessionFromReq(req);
    if (ownerSession) {
      req.auth = { role: 'OWNER', session: ownerSession };
      return next();
    }

    if (options.allowScanner) {
      const scannerToken = extractBearerToken(req);
      const scanner = getScannerFromToken(scannerToken);
      if (scanner) {
        req.auth = { role: 'SCANNER', scanner };
        return next();
      }
    }

    return res.status(401).json({
      error: 'Authentication required.',
      authConfigured: isAuthConfigured()
    });
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  sha256,
  normalizeIp,
  isPrivateLanIp,
  lanOnlyMiddleware,
  isAuthConfigured,
  setOwnerCredential,
  verifyOwnerCredential,
  checkRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  createOwnerSession,
  getOwnerSessionFromReq,
  destroyOwnerSession,
  getScannerFromToken,
  extractBearerToken,
  requireAuth
};
