/**
 * The last step of every Google/Apple sign-in, whichever way the id_token
 * arrived: resolve the account, start a session and (web) issue the one-time
 * code — all in one transaction, so a failure leaves nothing half-done.
 */
import { withTransaction } from '../../db/index.js';
import { createSession } from '../../utils/better-auth-session.js';
import { resolveOAuthAccount } from './accounts.js';
import { issueExchangeCode } from './exchangeCodes.js';

/**
 * @param {object} identity  the result of verifyIdToken (plus an optional better `name`)
 * @param {object} options
 * @param {import('express').Request} options.req
 * @param {'web'|'mobile'} options.platform
 * @param {boolean} [options.withExchangeCode]  web flow: also issue the one-time code
 * @returns {Promise<{ userId: string, isNewUser: boolean, notice?: string, session: { id: string, token: string, expiresAt: Date }, code?: string }>}
 */
export async function signInWithIdentity(identity, { req, platform, withExchangeCode = false }) {
  const userAgent = req?.headers?.['user-agent'];
  return withTransaction(async (client) => {
    const account = await resolveOAuthAccount(client, identity, {
      ipAddress: req?.ip,
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 500) : undefined,
    });
    const session = await createSession({ userId: account.userId, platform, req }, client);
    const result = { ...account, session };
    if (withExchangeCode) {
      result.code = await issueExchangeCode(client, {
        sessionId: session.id,
        userId: account.userId,
        isNewUser: account.isNewUser,
        notice: account.notice ?? null,
      });
    }
    return result;
  });
}
