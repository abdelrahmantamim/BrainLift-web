/**
 * Which BrainLift account a verified Google/Apple identity signs in to.
 *
 * In order:
 *   1. the account this provider identity is already linked to;
 *   2. the account with the same email address (any letter case) — the
 *      identity is linked to it;
 *   3. a new account.
 *
 * Email addresses of password sign-ups are not confirmed. So when step 2 finds
 * an account whose address was never verified, the provider has just proven
 * who really owns that address, and whoever created the password may not be
 * that person. Linking therefore removes the password and ends every existing
 * session of the account (the owner can set a new password with "Forgot
 * password"), marks the address verified and records a security event. An
 * identity whose address the provider has not verified is refused outright,
 * because steps 2 and 3 would otherwise trust an unproven address.
 */
import crypto from 'node:crypto';
import { insertProfileIfMissing } from '../../middleware/syncUser.middleware.js';
import { OAuthError } from './errors.js';

export const NOTICE_PASSWORD_RESET_REQUIRED = 'password_reset_required';

async function linkIdentity(client, { userId, provider, sub }) {
  await client.query(
    `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, NOW(), NOW())`,
    [crypto.randomUUID(), sub, provider, userId],
  );
}

/**
 * Must run inside a transaction (`client`).
 * @param {import('pg').PoolClient} client
 * @param {{ provider: string, sub: string, email: string|null, emailVerified: boolean, name: string|null, picture: string|null }} identity
 * @param {{ ipAddress?: string, userAgent?: string }} [context]  recorded with a security event
 * @returns {Promise<{ userId: string, isNewUser: boolean, notice?: string }>}
 */
export async function resolveOAuthAccount(client, identity, context = {}) {
  const { provider, sub, email, emailVerified, name, picture } = identity;

  if (email && !emailVerified) {
    throw new OAuthError(
      'email_not_verified',
      'Your email address has not been verified by the sign-in provider, so it cannot be used to sign in.',
      403,
    );
  }

  // Two simultaneous first sign-ins of one identity must not create two accounts.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`oauth-identity:${provider}:${sub}`]);

  const linked = await client.query(
    `SELECT a."userId" AS id
       FROM account a JOIN "user" u ON u.id = a."userId"
      WHERE a."providerId" = $1 AND a."accountId" = $2
      LIMIT 1`,
    [provider, sub],
  );
  if (linked.rows.length > 0) {
    return { userId: linked.rows[0].id, isNewUser: false };
  }

  if (!email) {
    // Apple may omit the address on later sign-ins; without a link there is nothing to go on.
    throw new OAuthError('email_required', 'The sign-in provider did not share an email address for this account.', 400);
  }

  // Serialise with any other request creating or linking the same address.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account-email:${email}`]);

  const existing = await client.query(
    `SELECT id, "emailVerified"
       FROM "user"
      WHERE lower(email) = $1
      ORDER BY (email = $1) DESC, "createdAt" ASC
      LIMIT 1
      FOR UPDATE`,
    [email],
  );

  if (existing.rows.length > 0) {
    const user = existing.rows[0];
    await linkIdentity(client, { userId: user.id, provider, sub });

    let notice;
    if (user.emailVerified !== true) {
      const removed = await client.query(
        `DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential' RETURNING password`,
        [user.id],
      );
      const hadPassword = removed.rows.some((row) => typeof row.password === 'string' && row.password.length > 0);
      // Whoever holds a session got it without ever proving they own the address.
      const sessions = await client.query('DELETE FROM session WHERE "userId" = $1', [user.id]);
      if (hadPassword) {
        await client.query(
          `INSERT INTO security_events (user_id, event_type, ip_address, user_agent, details)
           VALUES ($1, 'oauth_link_password_removed', $2, $3, $4::jsonb)`,
          [
            user.id,
            context.ipAddress ?? null,
            context.userAgent ?? null,
            JSON.stringify({ provider, sessionsRevoked: sessions.rowCount }),
          ],
        );
        notice = NOTICE_PASSWORD_RESET_REQUIRED;
      }
      await client.query('UPDATE "user" SET "emailVerified" = TRUE, "updatedAt" = NOW() WHERE id = $1', [user.id]);
    }
    return { userId: user.id, isNewUser: false, ...(notice ? { notice } : {}) };
  }

  const userId = crypto.randomUUID();
  const displayName = name || email.split('@')[0];
  await client.query(
    `INSERT INTO "user" (id, email, name, image, "emailVerified", role, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, TRUE, 'user', NOW(), NOW())`,
    [userId, email, displayName, picture],
  );
  // No study level yet: the app asks for it on first sign-in.
  await insertProfileIfMissing({ id: userId, email, name: displayName, avatarUrl: picture, studentType: null }, client);
  await linkIdentity(client, { userId, provider, sub });
  return { userId, isNewUser: true };
}
