// Email/password sign-in and session endpoints (mounted at /api/auth).
//
// Better Auth does the account work (creating users, hashing, reset tokens);
// sessions are read and ended here against the `session` table directly, the
// same way `requireAuth` reads them.
import express from 'express';
import { auth } from '../config/better-auth.config.js';
import { checkDatabase, query, withTransaction } from '../db/index.js';
import logger from '../utils/serverLogger.js';
import {
  getSessionByToken,
  extractToken,
  endPresentedSessions,
  deleteUserSessions,
  renewSession,
  setSessionCookie,
  clearSessionCookie,
  recordSecurityEvent,
} from '../utils/better-auth-session.js';
import { checkPassword, hashPassword, withPasswordCheck } from '../utils/passwordHash.js';
import { validatePassword } from '../utils/passwordPolicy.js';
import { detectPlatform, tagSessionPlatform } from '../utils/session-platform.js';
import { trackDeviceFingerprint } from '../middleware/deviceFingerprint.middleware.js';
import {
  requireAuth,
  requireAuthForRefresh,
  isServiceUnavailable,
  sendServiceUnavailable,
} from '../middleware/auth.middleware.js';
import { insertProfileIfMissing } from '../middleware/syncUser.middleware.js';
import {
  authLimiter,
  signInLimiter,
  signUpLimiter,
  passwordResetRequestLimiter,
  markCredentialsRejected,
} from '../middleware/rateLimiter.middleware.js';
import { validate } from '../middleware/validate.js';
import {
  signUpSchema,
  signInSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  updateUserSchema,
} from '../schemas/auth.schemas.js';
import { configuredWebProviders } from '../services/oauth/providers.js';
import { standInStatus } from '../services/oauth/standin.js';

const router = express.Router();

const INVALID_CREDENTIALS = 'Invalid email or password';

/**
 * Better Auth reports some database failures as its own "failed to create…"
 * errors. Before telling a client its request was wrong, make sure the
 * database is actually there; if it is not, the honest answer is "try again".
 */
async function isOutage(error) {
  if (isServiceUnavailable(error)) return true;
  const code = error?.body?.code;
  const statusCode = typeof error?.statusCode === 'number' ? error.statusCode : null;
  const opaque = statusCode === null || statusCode >= 500 || code === 'FAILED_TO_CREATE_USER' || code === 'FAILED_TO_CREATE_SESSION';
  if (!opaque) return false;
  const database = await checkDatabase();
  return !database.ok && database.transient !== false;
}

function betterAuthMessage(error, fallback) {
  return (typeof error?.body?.message === 'string' && error.body.message) || error?.message || fallback;
}

// Which sign-in buttons the web app should show.
router.get('/providers', (req, res) => {
  const providers = configuredWebProviders();
  const standIn = standInStatus(req).enabled;
  res.set('Cache-Control', 'no-store');
  res.json({
    google: providers.google || standIn,
    apple: providers.apple || standIn,
    standIn,
  });
});

router.post('/sign-up/email', signUpLimiter, validate(signUpSchema), async (req, res) => {
  const { email, password, name, username } = req.body;
  const displayName = name || username || email.split('@')[0];

  let result;
  try {
    result = await auth.api.signUpEmail({ body: { email, password, name: displayName }, asResponse: false });
  } catch (error) {
    if (await isOutage(error)) return sendServiceUnavailable(res);
    logger.warn('BetterAuth', 'Sign up refused:', betterAuthMessage(error, 'unknown'));
    return res.status(400).json({
      error: { message: betterAuthMessage(error, 'Sign up failed'), ...(error?.body?.code ? { code: error.body.code } : {}) },
    });
  }

  const token = result?.token ?? null;
  const userId = result?.user?.id;
  if (!userId) {
    return res.status(400).json({ error: { message: 'Sign up failed' } });
  }

  try {
    // Accounts made without a study level keep the default they always had.
    await insertProfileIfMissing({
      id: userId,
      email: result.user.email,
      name: displayName,
      studentType: req.body.studentType ?? req.body.student_type ?? 'high_school',
    });
    if (token) await tagSessionPlatform(token, detectPlatform(req));
  } catch (error) {
    // The account exists; ensureProfile creates the row on the first request.
    logger.error('BetterAuth', 'Profile creation after sign-up failed:', error);
  }

  let user = result.user;
  try {
    const sessionData = token ? await getSessionByToken(token) : null;
    if (sessionData) user = sessionData.user;
  } catch (error) {
    logger.error('BetterAuth', 'Could not load the new session:', error);
  }

  if (token) setSessionCookie(res, token);

  req.user = user;
  req.userId = userId;
  trackDeviceFingerprint(req, res, () => {});
  import('../services/email.service.js')
    .then(({ sendWelcomeEmail }) => sendWelcomeEmail(user.email, user.name))
    .catch((error) => logger.error('BetterAuth', 'Failed to send welcome email:', error));

  return res.json({ token, user });
});

/** Replace a legacy-format hash with a native one once the password has proven correct. */
async function upgradePasswordHash(userId, password) {
  try {
    const hash = await hashPassword(password);
    await query(
      `UPDATE account SET password = $1, "updatedAt" = NOW() WHERE "userId" = $2 AND "providerId" = 'credential'`,
      [hash, userId],
    );
    logger.info('BetterAuth', `Upgraded stored password hash for user ${userId}`);
  } catch (error) {
    // Not fatal: the old hash still verifies and the upgrade is retried next time.
    logger.error('BetterAuth', 'Password hash upgrade failed:', error);
  }
}

router.post('/sign-in/email', validate(signInSchema), signInLimiter, async (req, res) => {
  const { email, password } = req.body;

  let result;
  let check;
  try {
    ({ value: result, check } = await withPasswordCheck(
      () => auth.api.signInEmail({ body: { email, password }, asResponse: false }),
    ));
  } catch (error) {
    if (await isOutage(error)) return sendServiceUnavailable(res);
    if (error?.statusCode === 401) {
      markCredentialsRejected(res);
      return res.status(400).json({ error: { message: INVALID_CREDENTIALS, code: 'INVALID_CREDENTIALS' } });
    }
    logger.error('BetterAuth', 'Sign in error:', error);
    return res.status(400).json({ error: { message: betterAuthMessage(error, 'Sign in failed') } });
  }

  if (!result?.token || !result.user?.id) {
    return res.status(400).json({ error: { message: 'Sign in failed' } });
  }

  if (check?.needsRehash) await upgradePasswordHash(result.user.id, password);

  try {
    await tagSessionPlatform(result.token, detectPlatform(req));
    const sessionData = await getSessionByToken(result.token);
    if (sessionData) result.user = sessionData.user;
  } catch (error) {
    // The session was created; a failure to decorate the response must not undo the sign-in.
    logger.error('BetterAuth', 'Could not load profile data after sign-in:', error);
  }

  setSessionCookie(res, result.token);

  req.user = result.user;
  req.userId = result.user.id;
  trackDeviceFingerprint(req, res, () => {});

  return res.json({ redirect: false, token: result.token, user: result.user });
});

// "Is this token still signed in?" — null means no; an unreachable database
// is a 503 so that clients keep the token and ask again.
router.get('/get-session', async (req, res) => {
  const token = extractToken(req);
  if (!token) return res.json(null);

  let sessionData;
  try {
    sessionData = await getSessionByToken(token);
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Get session error:', error);
    return res.status(500).json({ error: { message: 'Failed to get session' } });
  }
  if (!sessionData) return res.json(null);

  return res.json({
    token: sessionData.session.token,
    user: sessionData.user,
    session: {
      id: sessionData.session.id,
      token: sessionData.session.token,
      userId: sessionData.session.userId,
      expiresAt: sessionData.session.expiresAt,
      platform: sessionData.session.platform,
    },
  });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// Ends the session(s) the request presents. Afterwards the token is unknown
// everywhere: requireAuth, get-session and the renewal endpoints.
router.post('/sign-out', async (req, res) => {
  let outcome;
  try {
    outcome = await endPresentedSessions(req);
  } catch (error) {
    // Do not pretend: the session still exists, so the cookie stays and the client can retry.
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Sign out error:', error);
    return res.status(500).json({ error: { message: 'Failed to sign out' } });
  }
  if (outcome.cookieEnded) clearSessionCookie(res);
  return res.json({ success: true });
});

/**
 * Keep a session alive: pushes its expiry out and returns the same token.
 * Also accepts a session that expired within the renewal grace period.
 * Shared by POST /api/auth/refresh-token and /api/auth/session/extend-session.
 */
export const refreshSessionHandlers = [requireAuthForRefresh, async (req, res) => {
  try {
    const expiresAt = await renewSession(req.session.token);
    if (!expiresAt) {
      return res.status(401).json({ error: { message: 'Session expired', code: 'INVALID_SESSION' } });
    }
    await tagSessionPlatform(req.session.token, detectPlatform(req));
    return res.json({
      token: req.session.token,
      sessionToken: req.session.token,
      user: req.user,
      expiresAt,
    });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Session renewal error:', error);
    return res.status(500).json({ error: { message: 'Failed to extend session' } });
  }
}];

router.post('/refresh-token', ...refreshSessionHandlers);

// Path kept as /forget-password for existing clients. The link in the email
// always points at WEB_APP_URL; a client-supplied redirect target is ignored.
router.post('/forget-password', validate(forgotPasswordSchema), passwordResetRequestLimiter, async (req, res) => {
  try {
    const result = await auth.api.requestPasswordReset({ body: { email: req.body.email }, asResponse: false });
    return res.json(result || { status: true });
  } catch (error) {
    if (await isOutage(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Forget password error:', error);
    return res.status(400).json({ error: { message: betterAuthMessage(error, 'Failed to send reset email') } });
  }
});

function policyError(password, userInfo) {
  const verdict = validatePassword(password, userInfo);
  if (verdict.valid) return null;
  return { message: verdict.errors[0], code: 'WEAK_PASSWORD', details: verdict.errors };
}

router.post('/reset-password', authLimiter, validate(resetPasswordSchema), async (req, res) => {
  const { token, newPassword } = req.body;
  const weak = policyError(newPassword);
  if (weak) return res.status(400).json({ error: weak });

  try {
    const result = await auth.api.resetPassword({ body: { token, newPassword }, asResponse: false });
    return res.json(result || { status: true });
  } catch (error) {
    if (await isOutage(error)) return sendServiceUnavailable(res);
    logger.warn('BetterAuth', 'Reset password refused:', betterAuthMessage(error, 'unknown'));
    return res.status(400).json({ error: { message: betterAuthMessage(error, 'Failed to reset password') } });
  }
});

/**
 * The one change-password implementation (also mounted at
 * POST /api/profile/change-password): checks the current password against
 * whatever hash format is stored, applies the password policy, stores a
 * native hash, keeps this session and ends all the user's other sessions.
 */
export const changePasswordHandlers = [requireAuth, authLimiter, validate(changePasswordSchema), async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const userId = req.user.id;

  try {
    const { rows } = await query(
      `SELECT id, password FROM account WHERE "userId" = $1 AND "providerId" = 'credential' LIMIT 1`,
      [userId],
    );
    const account = rows[0];
    if (!account || !account.password) {
      return res.status(400).json({
        error: {
          message: 'This account has no password yet. Sign out and use "Forgot password" to create one.',
          code: 'NO_PASSWORD',
        },
      });
    }

    const current = await checkPassword(account.password, currentPassword);
    if (!current.ok) {
      return res.status(400).json({ error: { message: 'Current password is incorrect', code: 'INVALID_PASSWORD' } });
    }

    const weak = policyError(newPassword, { email: req.user.email, name: req.user.name });
    if (weak) return res.status(400).json({ error: weak });
    if (newPassword === currentPassword) {
      return res.status(400).json({
        error: { message: 'New password must be different from the current password', code: 'SAME_PASSWORD' },
      });
    }

    const hash = await hashPassword(newPassword);
    const revoked = await withTransaction(async (client) => {
      await client.query('UPDATE account SET password = $1, "updatedAt" = NOW() WHERE id = $2', [hash, account.id]);
      const count = await deleteUserSessions(userId, { exceptToken: req.session.token }, client);
      await recordSecurityEvent({ userId, type: 'password_changed', req, details: { sessionsRevoked: count } }, client);
      return count;
    });

    logger.info('BetterAuth', `Password changed for user ${userId}; ${revoked} other session(s) ended`);
    return res.json({
      success: true,
      status: true,
      message: 'Password changed successfully. Other sessions have been logged out.',
    });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Change password error:', error);
    return res.status(500).json({ error: { message: 'Failed to change password' } });
  }
}];

router.post('/change-password', ...changePasswordHandlers);

// Only the display name and picture can be changed here. Anything privileged
// (role, emailVerified, …) is rejected by the schema.
router.patch('/update-user', requireAuth, validate(updateUserSchema), async (req, res) => {
  const { name, image } = req.body;
  if (name === undefined && image === undefined) {
    return res.status(400).json({ error: { message: 'No fields to update' } });
  }

  try {
    await withTransaction(async (client) => {
      if (name !== undefined) {
        await client.query('UPDATE "user" SET name = $1, "updatedAt" = NOW() WHERE id = $2', [name, req.user.id]);
        await client.query('UPDATE profiles SET full_name = $1, updated_at = NOW() WHERE id = $2::uuid', [name, req.user.id]);
      }
      if (image !== undefined) {
        await client.query('UPDATE "user" SET image = $1, "updatedAt" = NOW() WHERE id = $2', [image, req.user.id]);
      }
    });
    const sessionData = await getSessionByToken(req.session.token);
    return res.json({ status: true, user: sessionData?.user ?? req.user });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Update user error:', error);
    return res.status(500).json({ error: { message: 'Failed to update user' } });
  }
});

export default router;
