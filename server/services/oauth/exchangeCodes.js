/**
 * One-time codes that hand a finished web sign-in to the web app.
 *
 * The callback cannot give the session token to the browser in a URL (URLs
 * end up in history and logs). It redirects with a short random code instead;
 * the web app posts the code back and receives the token. A code works once,
 * for 60 seconds, and only its SHA-256 is stored.
 */
import crypto from 'node:crypto';
import { query } from '../../db/index.js';
import { OAuthError } from './errors.js';

export const EXCHANGE_CODE_TTL_MS = 60 * 1000;

const hashCode = (code) => crypto.createHash('sha256').update(code).digest('hex');

/**
 * @param {{ query: Function }} executor  transaction client (or anything with `.query`)
 * @returns {Promise<string>} the code to put in the redirect
 */
export async function issueExchangeCode(executor, { sessionId, userId, isNewUser = false, notice = null, ttlMs = EXCHANGE_CODE_TTL_MS }) {
  const code = crypto.randomBytes(32).toString('base64url');
  await executor.query(
    `INSERT INTO oauth_exchange_codes (code_hash, session_id, user_id, is_new_user, notice, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [hashCode(code), sessionId, userId, isNewUser, notice, new Date(Date.now() + ttlMs)],
  );
  // Spent and expired rows have no further use.
  await executor.query(`DELETE FROM oauth_exchange_codes WHERE expires_at < NOW() - INTERVAL '1 hour'`);
  return code;
}

/**
 * Spend a code. Atomic: of two requests presenting the same code, exactly one
 * succeeds; the other (a replay, or a thief who was slower) gets an error and
 * the session handed out to the first is left alone.
 * @returns {Promise<{ token: string, userId: string, isNewUser: boolean, notice: string | null }>}
 * @throws {OAuthError} invalid_code
 */
export async function redeemExchangeCode(code) {
  const refused = () => new OAuthError('invalid_code', 'This sign-in link is invalid, has expired or was already used. Please sign in again.', 400);
  if (typeof code !== 'string' || code.length < 20 || code.length > 200) throw refused();

  const { rows } = await query(
    `UPDATE oauth_exchange_codes
        SET used_at = NOW()
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()
      RETURNING session_id, user_id, is_new_user, notice`,
    [hashCode(code)],
  );
  if (rows.length === 0) throw refused();

  const session = await query(
    'SELECT token FROM session WHERE id = $1 AND "userId" = $2 AND "expiresAt" > NOW()',
    [rows[0].session_id, rows[0].user_id],
  );
  if (session.rows.length === 0) throw refused();

  return {
    token: session.rows[0].token,
    userId: rows[0].user_id,
    isNewUser: rows[0].is_new_user === true,
    notice: rows[0].notice ?? null,
  };
}
