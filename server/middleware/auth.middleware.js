// Request authentication.
//
// A request is authenticated by its session token (bearer header or cookie),
// looked up in the `session` table on every request. After `requireAuth`:
//   req.user    { id, email, name, role, emailVerified, … }
//   req.userId  === req.user.id — the one canonical user id (a UUID string)
//   req.session { id, token, userId, expiresAt, platform }
//
// A database that cannot be reached is answered with a retryable 503. It is
// never reported as 401: clients sign the user out on 401, and an outage must
// not sign anyone out.

import { isDbUnavailable, sendDbUnavailable, SERVICE_UNAVAILABLE_BODY } from '../db/http.js';
import logger from '../utils/serverLogger.js';
import { getSessionByToken, getExpiredSessionByToken, extractToken } from '../utils/better-auth-session.js';

/** The app-wide "try again shortly" answer (503 + Retry-After) for an unreachable dependency. */
export function sendServiceUnavailable(res) {
  return sendDbUnavailable(res);
}

/**
 * True for errors that mean "a dependency is down right now" — the database,
 * or a sign-in provider — as opposed to a bug or bad input.
 */
export function isServiceUnavailable(error) {
  return Boolean(error) && (error.code === 'SERVICE_UNAVAILABLE' || isDbUnavailable(error));
}

// Set once the session lookup has run for this request, so the admin check
// knows `req.user.role` was read from the database just now.
const AUTHENTICATED = Symbol('authenticated');

/**
 * Look up the session a request presents and attach it to `req`.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, body: object }>}
 *          on failure, `status` 503 means "could not check", 401 means "not signed in"
 */
export async function authenticateRequest(req, { allowRecentlyExpired = false } = {}) {
  const token = extractToken(req);
  if (!token) {
    return { ok: false, status: 401, body: { error: { message: 'Authentication required', code: 'AUTH_REQUIRED' } } };
  }

  let sessionData;
  try {
    sessionData = await getSessionByToken(token);
    if (!sessionData && allowRecentlyExpired) {
      sessionData = await getExpiredSessionByToken(token);
    }
  } catch (error) {
    if (isServiceUnavailable(error)) {
      return { ok: false, status: 503, body: SERVICE_UNAVAILABLE_BODY };
    }
    logger.error('Auth', 'Session lookup failed:', error);
    return { ok: false, status: 500, body: { error: { message: 'Authentication error', code: 'AUTH_ERROR' } } };
  }

  if (!sessionData || !sessionData.user) {
    return { ok: false, status: 401, body: { error: { message: 'Invalid or expired session', code: 'INVALID_SESSION' } } };
  }

  req.user = sessionData.user;
  req.session = sessionData.session;
  req.userId = sessionData.user.id;
  req.profileExists = sessionData.profileExists;
  req[AUTHENTICATED] = true;
  return { ok: true };
}

async function authenticate(req, res, options) {
  const outcome = await authenticateRequest(req, options);
  if (outcome.ok) return true;
  if (outcome.status === 503) sendDbUnavailable(res);
  else res.status(outcome.status).json(outcome.body);
  return false;
}

export const requireAuth = async (req, res, next) => {
  if (await authenticate(req, res)) next();
};

// Older name, used by several routers.
export const authMiddleware = requireAuth;
export const strictAuthMiddleware = requireAuth;

// For the session-renewal endpoints: also accepts a session that expired
// within the renewal grace period. A signed-out session has no row and is
// rejected like any unknown token.
export const requireAuthForRefresh = async (req, res, next) => {
  if (await authenticate(req, res, { allowRecentlyExpired: true })) next();
};

/**
 * The single administrator check. Works on its own (it authenticates the
 * request) or after `requireAuth`. Administrator means `"user".role = 'admin'`
 * as read from the database for this very request — there is no token claim,
 * environment allowlist or second user table that grants it.
 */
export const requireAdmin = async (req, res, next) => {
  if (!req[AUTHENTICATED] && !(await authenticate(req, res))) return;

  if (req.user.role !== 'admin') {
    logger.warn('Auth', `Admin access denied for user ${req.user.id}`);
    return res.status(403).json({ error: { message: 'Admin access required', code: 'ADMIN_REQUIRED' } });
  }

  req.admin = { id: req.user.id, email: req.user.email, name: req.user.name, role: 'admin' };
  req.adminId = req.user.id;
  req.adminEmail = req.user.email;
  req.adminRole = 'admin';
  next();
};

export const adminAuthMiddleware = requireAdmin;
