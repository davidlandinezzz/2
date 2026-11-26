'use strict';

const crypto = require('crypto');
const config = require('./config');

const COOKIE_NAME = 'dross_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 h: una jornada clínica

// Clave HMAC derivada de APP_PASSWORD: si cambia la contraseña, todas las
// sesiones existentes quedan invalidadas automáticamente.
const SIGNING_KEY = crypto
  .createHmac('sha256', 'dross-soap-notes/session/v1')
  .update(config.appPassword || crypto.randomBytes(32))
  .digest();

const PASSWORD_DIGEST = crypto.createHash('sha256').update(config.appPassword || '').digest();

// Sesiones cerradas explícitamente (logout) hasta su expiración natural.
const revoked = new Map();

function sign(payload) {
  return crypto.createHmac('sha256', SIGNING_KEY).update(payload).digest('base64url');
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function checkPassword(input) {
  if (typeof input !== 'string' || !input || input.length > 1024) return false;
  const digest = crypto.createHash('sha256').update(input).digest();
  return crypto.timingSafeEqual(digest, PASSWORD_DIGEST);
}

function createToken() {
  const exp = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  const payload = `${exp}.${nonce}`;
  return { token: `${payload}.${sign(payload)}`, exp, nonce };
}

function verifyToken(token) {
  if (typeof token !== 'string' || token.length > 256) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [expStr, nonce, sig] = parts;
  const payload = `${expStr}.${nonce}`;
  if (!safeEqualStr(sig, sign(payload))) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  if (revoked.has(nonce)) return null;
  return { exp, nonce };
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function sessionFromRequest(req) {
  const cookies = parseCookies(req.headers && req.headers.cookie);
  return verifyToken(cookies[COOKIE_NAME]);
}

function isSecureRequest(req) {
  if (req.secure) return true;
  return false;
}

function cookieAttrs(req, maxAgeSec) {
  const attrs = [`Path=/`, `HttpOnly`, `SameSite=Lax`, `Max-Age=${maxAgeSec}`];
  if (isSecureRequest(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function issueSession(req, res) {
  const { token } = createToken();
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; ${cookieAttrs(req, Math.floor(SESSION_TTL_MS / 1000))}`);
}

function clearSession(req, res) {
  const s = sessionFromRequest(req);
  if (s) revoked.set(s.nonce, s.exp);
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttrs(req, 0)}`);
}

// Limpieza periódica de sesiones revocadas ya expiradas.
setInterval(() => {
  const now = Date.now();
  for (const [nonce, exp] of revoked) if (exp < now) revoked.delete(nonce);
}, 60 * 60 * 1000).unref();

// ── Límite de intentos de inicio de sesión (por IP) ─────────────
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const failures = new Map();

function loginBlocked(ip) {
  const rec = failures.get(ip);
  if (!rec) return 0;
  if (rec.reset < Date.now()) {
    failures.delete(ip);
    return 0;
  }
  return rec.count >= LOGIN_MAX_FAILURES ? Math.ceil((rec.reset - Date.now()) / 1000) : 0;
}

function recordFailure(ip) {
  const now = Date.now();
  const rec = failures.get(ip);
  if (!rec || rec.reset < now) failures.set(ip, { count: 1, reset: now + LOGIN_WINDOW_MS });
  else rec.count += 1;
}

function clearFailures(ip) {
  failures.delete(ip);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of failures) if (rec.reset < now) failures.delete(ip);
}, 10 * 60 * 1000).unref();

module.exports = {
  COOKIE_NAME,
  checkPassword,
  sessionFromRequest,
  issueSession,
  clearSession,
  loginBlocked,
  recordFailure,
  clearFailures,
  _test: { createToken, verifyToken, parseCookies },
};
