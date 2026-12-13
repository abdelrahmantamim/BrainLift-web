/**
 * The browser-bound state of one web sign-in attempt.
 *
 * `/start` puts { provider, state, nonce, PKCE verifier, next } in an
 * encrypted, authenticated, httpOnly cookie; the provider only ever sees the
 * state value, the nonce and the PKCE challenge. The callback accepts a
 * response only from the browser that holds the matching cookie, which is what
 * stops a sign-in started by an attacker from being completed in a victim's
 * browser (and the reverse).
 */
import crypto from 'node:crypto';
import { OAuthError } from './errors.js';

export const STATE_COOKIE = 'bl_oauth_state';
export const STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_NEXT = '/dashboard';

let ephemeralSecret = null;

function sealingKey() {
  let secret = process.env.BETTER_AUTH_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('BETTER_AUTH_SECRET must be set to use Google/Apple sign-in');
    }
    // Development without a configured secret: cookies simply do not survive a restart.
    ephemeralSecret ??= crypto.randomBytes(32).toString('hex');
    secret = ephemeralSecret;
  }
  return crypto.createHash('sha256').update(`brainlift:oauth-state:v1:${secret}`).digest();
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function pkceChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

/**
 * Where to send the user after sign-in: a path inside the web app, or the
 * default. Anything that could leave the site — an absolute URL, `//host`,
 * backslash tricks, control characters — is replaced by the default.
 */
export function sanitizeNext(next) {
  if (typeof next !== 'string' || next.length === 0 || next.length > 512) return DEFAULT_NEXT;
  if (!next.startsWith('/') || next.startsWith('//')) return DEFAULT_NEXT;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return DEFAULT_NEXT;
  try {
    // Must still be same-origin once a browser has normalised it.
    const resolved = new URL(next, 'https://app.invalid');
    if (resolved.origin !== 'https://app.invalid') return DEFAULT_NEXT;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return DEFAULT_NEXT;
  }
}

export function sealState(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealingKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify({ ...payload, at: Date.now() }), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** @returns {object | null} the payload, or null when the cookie is absent, altered or too old */
export function unsealState(value) {
  if (typeof value !== 'string' || value.length < 40 || value.length > 4096) return null;
  try {
    const raw = Buffer.from(value, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealingKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    if (typeof payload?.at !== 'number' || Date.now() - payload.at > STATE_TTL_MS) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Cookie attributes. Apple answers with a cross-site POST, and browsers only
 * attach a cookie to that when it is `SameSite=None; Secure`. Plain http only
 * occurs in local development, where every hop is same-site and Lax works.
 */
export function stateCookieOptions(req) {
  const secure = req.secure === true;
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/api/oauth/web',
  };
}

/**
 * Check a callback against the cookie of the browser making it.
 * @returns the unsealed payload
 * @throws {OAuthError} state_missing | state_mismatch
 */
export function checkState(cookieValue, returnedState, provider) {
  const payload = unsealState(cookieValue);
  if (!payload) {
    throw new OAuthError('state_missing', 'This sign-in attempt has expired or was started in another browser. Please try again.');
  }
  const expected = Buffer.from(String(payload.state ?? ''));
  const actual = Buffer.from(typeof returnedState === 'string' ? returnedState : '');
  if (expected.length === 0 || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual) || payload.provider !== provider) {
    throw new OAuthError('state_mismatch', 'This sign-in response does not match the attempt started in this browser. Please try again.');
  }
  return payload;
}
