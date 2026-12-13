// Sign-in for the admin dashboard (mounted at /api/admin/auth).
//
// An administrator is an ordinary account whose `"user".role` is 'admin'. The
// token handed to the dashboard is a normal session token from the `session`
// table, so signing out, changing the password or removing the role takes
// effect immediately — there is no separate admin token that outlives them.
import express from 'express';
import { query } from '../db/index.js';
import { validate } from '../middleware/validate.js';
import { adminLoginSchema } from '../schemas/auth.schemas.js';
import {
  requireAdmin,
  authenticateRequest,
  isServiceUnavailable,
  sendServiceUnavailable,
} from '../middleware/auth.middleware.js';
import { signInLimiter, markCredentialsRejected } from '../middleware/rateLimiter.middleware.js';
import {
  createSession,
  endPresentedSessions,
  recordSecurityEvent,
  renewSession,
} from '../utils/better-auth-session.js';
import { checkPassword, hashPassword } from '../utils/passwordHash.js';
import { detectPlatform } from '../utils/session-platform.js';
import logger from '../utils/serverLogger.js';

const router = express.Router();

// Dashboard sessions are short; the dashboard renews them while it is in use.
const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const adminUser = (user) => ({ id: user.id, email: user.email, name: user.name, role: 'admin' });

router.post('/login', validate(adminLoginSchema), signInLimiter, async (req, res) => {
  const { email, password } = req.body;

  try {
    const { rows } = await query(
      `SELECT u.id, u.email, u.name, u.role, a.password
         FROM "user" u
         LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential'
        WHERE lower(u.email) = $1
        ORDER BY (u.role = 'admin') DESC, (u.email = $1) DESC
        LIMIT 1`,
      [email],
    );
    const candidate = rows[0];

    let check = { ok: false };
    if (candidate && candidate.role === 'admin' && candidate.password) {
      check = await checkPassword(candidate.password, password);
    } else {
      // Spend the same effort whether or not the account exists or is an administrator.
      await hashPassword(password);
    }

    if (!check.ok) {
      markCredentialsRejected(res);
      logger.warn('AdminAuth', 'Rejected admin sign-in attempt');
      return res.status(401).json({ error: { message: 'Invalid credentials', code: 'INVALID_CREDENTIALS' } });
    }

    if (check.needsRehash) {
      // Migrated administrators arrive with bcrypt hashes; move them to the native format.
      await query(
        `UPDATE account SET password = $1, "updatedAt" = NOW() WHERE "userId" = $2 AND "providerId" = 'credential'`,
        [await hashPassword(password), candidate.id],
      );
    }

    const session = await createSession({
      userId: candidate.id,
      platform: detectPlatform(req),
      req,
      ttlMs: ADMIN_SESSION_TTL_MS,
    });
    await recordSecurityEvent({ userId: candidate.id, type: 'admin_sign_in', req });

    return res.json({ success: true, token: session.token, user: adminUser(candidate) });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('AdminAuth', 'Login error:', error);
    return res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

router.post('/logout', async (req, res) => {
  try {
    await endPresentedSessions(req);
    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('AdminAuth', 'Logout error:', error);
    return res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

router.get('/check', requireAdmin, (req, res) => {
  res.json({ success: true, user: adminUser(req.user) });
});

// The dashboard calls this when a request came back 401. A session that is
// gone (signed out, revoked, long expired) is answered with 403, not 401:
// the dashboard retries on 401, and "ended" must end the retrying.
const refreshRefused = (res) => res.status(403).json({
  error: { message: 'Admin session has ended. Please sign in again.', code: 'ADMIN_SESSION_ENDED' },
});

router.post('/refresh', async (req, res) => {
  const outcome = await authenticateRequest(req, { allowRecentlyExpired: true });
  if (!outcome.ok) {
    if (outcome.status === 503) return sendServiceUnavailable(res);
    if (outcome.status === 500) return res.status(500).json(outcome.body);
    return refreshRefused(res);
  }
  if (req.user.role !== 'admin') return refreshRefused(res);

  try {
    const expiresAt = await renewSession(req.session.token, ADMIN_SESSION_TTL_MS);
    if (!expiresAt) return refreshRefused(res);
    return res.json({ success: true, token: req.session.token, user: adminUser(req.user) });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('AdminAuth', 'Refresh error:', error);
    return res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

export default router;
