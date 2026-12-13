// Session upkeep (mounted at /api/auth/session).
import express from 'express';
import { getSessionByToken, extractToken } from '../utils/better-auth-session.js';
import { isServiceUnavailable, sendServiceUnavailable } from '../middleware/auth.middleware.js';
import logger from '../utils/serverLogger.js';
import { refreshSessionHandlers } from './better-auth.routes.js';

const router = express.Router();

// Same implementation as POST /api/auth/refresh-token.
router.post('/extend-session', ...refreshSessionHandlers);

router.get('/session-info', async (req, res) => {
  const token = extractToken(req);
  if (!token) {
    return res.json({ isValid: false, message: 'No token provided' });
  }

  let sessionData;
  try {
    sessionData = await getSessionByToken(token);
  } catch (error) {
    // "Could not check" must not read as "not valid".
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('BetterAuth', 'Session info error:', error);
    return res.status(500).json({ error: { message: 'Failed to check session' } });
  }

  if (!sessionData) {
    return res.json({ isValid: false, message: 'Session not found' });
  }

  const hoursUntilExpiry = (new Date(sessionData.session.expiresAt) - Date.now()) / (1000 * 60 * 60);
  return res.json({
    isValid: true,
    expiresAt: sessionData.session.expiresAt,
    hoursUntilExpiry,
    shouldRefresh: hoursUntilExpiry < 24,
    userId: sessionData.user.id,
  });
});

export default router;
