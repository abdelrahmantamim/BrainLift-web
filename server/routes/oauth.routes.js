// Google / Apple sign-in for the mobile apps (mounted at /api/oauth).
//
// The app obtains an id_token from the provider's native SDK and posts it
// here. The token goes through the same verification and the same account
// resolution as the web flow, and the answer is a normal session token.
import express from 'express';
import { isServiceUnavailable, sendServiceUnavailable } from '../middleware/auth.middleware.js';
import { authLimiter } from '../middleware/rateLimiter.middleware.js';
import { OAuthError, OAuthUnavailableError } from '../services/oauth/errors.js';
import { verifyIdToken } from '../services/oauth/idToken.js';
import { mobileVerifier } from '../services/oauth/providers.js';
import { signInWithIdentity } from '../services/oauth/signIn.js';
import { getSessionByToken } from '../utils/better-auth-session.js';
import { detectPlatform } from '../utils/session-platform.js';
import logger from '../utils/serverLogger.js';

const router = express.Router();

const LABEL = { google: 'Google', apple: 'Apple' };

function appleFullName(fullName) {
  if (!fullName || typeof fullName !== 'object') return null;
  const full = [fullName.givenName, fullName.familyName]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ')
    .trim();
  return full ? full.slice(0, 100) : null;
}

const mobileSignIn = (provider) => async (req, res) => {
  const token = provider === 'apple' ? req.body?.identityToken : req.body?.idToken;
  if (typeof token !== 'string' || token.length === 0) {
    return res.status(400).json({
      error: { message: provider === 'apple' ? 'Identity token is required' : 'Google ID token is required' },
    });
  }

  const verifier = mobileVerifier(provider);
  if (verifier.audiences.length === 0) {
    logger.error('OAuth', `${LABEL[provider]} sign-in is not configured (no client id)`);
    return res.status(500).json({ error: { message: `${LABEL[provider]} Sign-In is not configured` } });
  }

  try {
    // Identity comes only from the verified token, never from other fields of the request.
    const identity = await verifyIdToken(token, {
      ...verifier,
      nonce: typeof req.body.nonce === 'string' && req.body.nonce ? req.body.nonce : undefined,
      allowHashedNonce: true,
    });
    if (!identity.name && provider === 'apple') identity.name = appleFullName(req.body.fullName);

    const result = await signInWithIdentity(identity, { req, platform: detectPlatform(req) });
    const sessionData = await getSessionByToken(result.session.token);

    logger.info('OAuth', `${LABEL[provider]} sign-in completed for user ${result.userId}${result.isNewUser ? ' (new account)' : ''}`);
    return res.json({
      success: true,
      user: { ...sessionData.user, hasOAuthAccount: true, authMethod: provider },
      token: result.session.token,
      sessionToken: result.session.token,
      isNewUser: result.isNewUser,
      ...(result.notice ? { notice: result.notice } : {}),
    });
  } catch (error) {
    if (error instanceof OAuthUnavailableError || isServiceUnavailable(error)) return sendServiceUnavailable(res);
    if (error instanceof OAuthError) {
      const message = error.code === 'invalid_token'
        ? (provider === 'apple' ? 'Invalid Apple identity token' : 'Invalid Google ID token')
        : error.message;
      return res.status(error.status).json({ error: { message, code: error.code.toUpperCase() } });
    }
    logger.error('OAuth', `${LABEL[provider]} sign-in error:`, error);
    return res.status(500).json({ error: { message: `Failed to authenticate with ${LABEL[provider]}` } });
  }
};

router.post('/apple/mobile', authLimiter, mobileSignIn('apple'));
router.post('/google/mobile', authLimiter, mobileSignIn('google'));
// Older app builds post to the short path.
router.post('/google', authLimiter, mobileSignIn('google'));

export default router;
