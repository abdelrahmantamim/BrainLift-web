// Session storage shared by every way of signing in.
//
// A session is one row of the `session` table; its `token` is what clients
// present, either as `Authorization: Bearer <token>` or in the
// `better-auth.session_token` cookie. Everything here runs on the shared
// database pool and lets a database outage surface as DbUnavailableError —
// callers turn that into a retryable 503, never into "not signed in".

import crypto from 'node:crypto';
import { query } from '../db/index.js';

export const SESSION_COOKIE = 'better-auth.session_token';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// How long after expiry a session that was never signed out can still be renewed.
export const SESSION_RENEWAL_GRACE_MS = 24 * 60 * 60 * 1000;

// profiles.id is a uuid and "user".id is text holding that uuid. Casting the
// single user row (guarded, so an unexpected value cannot raise) keeps the
// join on the profiles primary key.
const SESSION_SELECT = `
  SELECT s.id AS session_id, s."userId" AS session_user_id, s."expiresAt" AS session_expires_at,
         s."createdAt" AS session_created_at, s."updatedAt" AS session_updated_at,
         s.token AS session_token, s.platform AS session_platform,
         u.id, u.email, u.name, u.image, u."emailVerified", u.role, u."createdAt", u."updatedAt",
         p.id AS profile_id, p.avatar_url, p.full_name, p.student_type, p.chat_background_url
    FROM session s
    JOIN "user" u ON u.id = s."userId"
    LEFT JOIN profiles p
      ON p.id = CASE WHEN u.id ~ '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$' THEN u.id::uuid END
   WHERE s.token = $1`;

function toSessionData(row) {
  const displayName = row.full_name || row.name;
  const studentType = row.student_type ?? null;
  return {
    user: {
      id: row.id,
      email: row.email,
      // The profile is what users edit, so it wins over the name captured at sign-up.
      name: displayName,
      username: displayName,
      image: row.image || row.avatar_url || null,
      avatar_url: row.avatar_url ?? null,
      avatarUrl: row.avatar_url ?? null,
      // null means the study level has not been chosen yet (new Google/Apple accounts).
      student_type: studentType,
      studentType,
      chat_background_url: row.chat_background_url ?? null,
      emailVerified: row.emailVerified === true,
      role: row.role || 'user',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    },
    session: {
      id: row.session_id,
      userId: row.session_user_id,
      expiresAt: row.session_expires_at,
      createdAt: row.session_created_at,
      updatedAt: row.session_updated_at,
      token: row.session_token,
      platform: row.session_platform || 'mobile',
    },
    profileExists: row.profile_id != null,
  };
}

/**
 * The live session for a token, with its user and profile.
 * Resolves null when there is no such session; throws when the database
 * cannot answer (DbUnavailableError for an outage).
 * @returns {Promise<{ user: object, session: object, profileExists: boolean } | null>}
 */
export async function getSessionByToken(token) {
  if (!token) return null;
  const { rows } = await query(`${SESSION_SELECT} AND s."expiresAt" > NOW()`, [token]);
  return rows.length > 0 ? toSessionData(rows[0]) : null;
}

/**
 * Like getSessionByToken, but also finds a session that expired within the
 * renewal grace period. A signed-out session has no row and is never found.
 */
export async function getExpiredSessionByToken(token) {
  if (!token) return null;
  const { rows } = await query(
    `${SESSION_SELECT} AND s."expiresAt" > NOW() - ($2 * INTERVAL '1 millisecond')`,
    [token, SESSION_RENEWAL_GRACE_MS],
  );
  return rows.length > 0 ? toSessionData(rows[0]) : null;
}

/** The session row for a token regardless of expiry (used to tell "expired" from "gone"). */
export async function findSessionRow(token) {
  if (!token) return null;
  const { rows } = await query('SELECT id, "userId", "expiresAt" FROM session WHERE token = $1', [token]);
  return rows[0] ?? null;
}

function bearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string' || !/^Bearer\s+/i.test(header)) return null;
  const token = header.replace(/^Bearer\s+/i, '').trim();
  return token.length > 0 ? token : null;
}

function cookieToken(req) {
  const value = req?.cookies?.[SESSION_COOKIE];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The session token a request presents. An explicit Authorization header wins
 * over the cookie, so a stale cookie can never shadow a valid bearer token.
 */
export function extractToken(req) {
  return bearerToken(req) ?? cookieToken(req);
}

/** Every distinct token on the request (sign-out ends all of them). */
export function extractAllTokens(req) {
  return [...new Set([bearerToken(req), cookieToken(req)].filter(Boolean))];
}

/**
 * Create a session row.
 * @param {object} options
 * @param {string} options.userId
 * @param {'web'|'mobile'} [options.platform]
 * @param {import('express').Request} [options.req]  for the address and user agent
 * @param {number} [options.ttlMs]
 * @param {{ query: Function }} [executor]  a transaction client; defaults to the shared pool
 * @returns {Promise<{ id: string, token: string, userId: string, expiresAt: Date, platform: string }>}
 */
export async function createSession({ userId, platform = 'mobile', req, ttlMs = SESSION_TTL_MS }, executor) {
  const run = executor ? (text, params) => executor.query(text, params) : query;
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs);
  const userAgent = req?.headers?.['user-agent'];
  await run(
    `INSERT INTO session (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "ipAddress", "userAgent", platform)
     VALUES ($1, $2, $3, $4, NOW(), NOW(), $5, $6, $7)`,
    [id, token, userId, expiresAt, req?.ip ?? null, typeof userAgent === 'string' ? userAgent.slice(0, 500) : null, platform],
  );
  return { id, token, userId, expiresAt, platform };
}

/** End the session behind a token. Returns how many rows were removed (0 or 1). */
export async function deleteSessionByToken(token) {
  if (!token) return 0;
  const { rowCount } = await query('DELETE FROM session WHERE token = $1', [token]);
  return rowCount;
}

/**
 * Sign-out: end the session(s) a request presents.
 *
 * Normally the bearer token and the cookie are the same session, or two
 * sessions of the same person in one browser, and both end. The one thing left
 * alone is a cookie that provably belongs to someone else than the bearer
 * token's user: on a shared computer a delayed sign-out for the previous
 * person must not sign out whoever is using it now.
 * @returns {Promise<{ ended: number, cookieEnded: boolean }>} `cookieEnded` says whether to clear the cookie
 */
export async function endPresentedSessions(req) {
  const bearer = bearerToken(req);
  const cookie = cookieToken(req);
  let ended = 0;

  let cookieIsSomeoneElses = false;
  if (bearer && cookie && bearer !== cookie) {
    const [bearerRow, cookieRow] = await Promise.all([findSessionRow(bearer), findSessionRow(cookie)]);
    cookieIsSomeoneElses = Boolean(bearerRow && cookieRow && bearerRow.userId !== cookieRow.userId);
  }

  if (bearer) ended += await deleteSessionByToken(bearer);
  const endCookie = Boolean(cookie) && !cookieIsSomeoneElses;
  if (endCookie && cookie !== bearer) ended += await deleteSessionByToken(cookie);
  return { ended, cookieEnded: endCookie || !cookie };
}

/** End every session of a user, optionally keeping one (the device making the request). */
export async function deleteUserSessions(userId, { exceptToken } = {}, executor) {
  const run = executor ? (text, params) => executor.query(text, params) : query;
  const { rowCount } = exceptToken
    ? await run('DELETE FROM session WHERE "userId" = $1 AND token <> $2', [userId, exceptToken])
    : await run('DELETE FROM session WHERE "userId" = $1', [userId]);
  return rowCount;
}

/**
 * Push a session's expiry out to a full lifetime from now. Works for a live
 * session and for one inside the renewal grace period; a deleted (signed-out)
 * or long-expired session is not revived and yields null.
 * @returns {Promise<Date | null>} the new expiry
 */
export async function renewSession(token, ttlMs = SESSION_TTL_MS) {
  if (!token) return null;
  const { rows } = await query(
    `UPDATE session
        SET "expiresAt" = $2, "updatedAt" = NOW()
      WHERE token = $1 AND "expiresAt" > NOW() - ($3 * INTERVAL '1 millisecond')
      RETURNING "expiresAt"`,
    [token, new Date(Date.now() + ttlMs), SESSION_RENEWAL_GRACE_MS],
  );
  return rows[0]?.expiresAt ?? null;
}

/** Options for the session cookie, so every route sets and clears it identically. */
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  };
}

export function setSessionCookie(res, token, expiresAt) {
  const maxAge = Math.max(0, new Date(expiresAt ?? Date.now() + SESSION_TTL_MS).getTime() - Date.now());
  res.cookie(SESSION_COOKIE, token, { ...sessionCookieOptions(), maxAge });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
}

/**
 * Append a row to `security_events`. Pass a transaction client to make the
 * record part of the change it describes; without one it is best-effort.
 */
export async function recordSecurityEvent({ userId, type, req, details = {} }, executor) {
  const userAgent = req?.headers?.['user-agent'];
  const params = [
    userId ?? null,
    type,
    req?.ip ?? null,
    typeof userAgent === 'string' ? userAgent.slice(0, 500) : null,
    JSON.stringify(details),
  ];
  const text = `INSERT INTO security_events (user_id, event_type, ip_address, user_agent, details)
                VALUES ($1, $2, $3, $4, $5::jsonb)`;
  if (executor) return executor.query(text, params);
  return query(text, params).catch(() => {});
}

export default {
  getSessionByToken,
  getExpiredSessionByToken,
  extractToken,
};
