// Google / Apple sign-in for the web app (mounted at /api/oauth/web).
//
//   GET  /:provider/start?next=/path   set the state cookie, go to the provider
//   GET  /google/callback              Google returns here (authorization code + PKCE)
//   POST /apple/callback               Apple returns here (form_post with the id_token)
//   POST /exchange { code }            the web app swaps the one-time code for the session
//   GET|POST /standin/authorize        the local stand-in "provider" (development only)
//
// The callbacks never put a session token in a URL: they redirect to
// `${WEB_APP_URL}/auth/callback#code=<one-time>&next=<path>` (or `#error=<reason>`).
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { isServiceUnavailable, sendServiceUnavailable } from '../middleware/auth.middleware.js';
import { authLimiter } from '../middleware/rateLimiter.middleware.js';
import { validate } from '../middleware/validate.js';
import { exchangeCodeSchema } from '../schemas/auth.schemas.js';
import { OAuthError, OAuthUnavailableError } from '../services/oauth/errors.js';
import { redeemExchangeCode } from '../services/oauth/exchangeCodes.js';
import { verifyIdToken } from '../services/oauth/idToken.js';
import { PROVIDERS, webProvider } from '../services/oauth/providers.js';
import { signInWithIdentity } from '../services/oauth/signIn.js';
import {
  announceStandIn,
  createStandInCode,
  issueStandInIdToken,
  renderStandInFormPost,
  renderStandInPage,
  standInPageHeaders,
  standInStatus,
} from '../services/oauth/standin.js';
import {
  STATE_COOKIE,
  STATE_TTL_MS,
  checkState,
  pkceChallenge,
  randomToken,
  sanitizeNext,
  sealState,
  stateCookieOptions,
} from '../services/oauth/state.js';
import { getPublicApiUrl, getWebAppUrl } from '../services/oauth/urls.js';
import { getSessionByToken, setSessionCookie } from '../utils/better-auth-session.js';
import logger from '../utils/serverLogger.js';

const router = express.Router();

announceStandIn();

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const callbackUrl = (req, provider, standIn) =>
  `${getPublicApiUrl(req, { fromRequest: standIn })}/api/oauth/web/${provider}/callback`;

// The fragment is not sent to any server and is not logged by proxies.
function redirectToWebApp(res, params) {
  res.redirect(302, `${getWebAppUrl()}/auth/callback#${new URLSearchParams(params).toString()}`);
}

function wantsJson(req) {
  return req.accepts(['html', 'json']) === 'json';
}

// Nothing was verified and nothing was created; the user can simply try again.
function sendUnavailable(req, res) {
  if (wantsJson(req)) return sendServiceUnavailable(res);
  const loginUrl = `${getWebAppUrl()}/auth/login`;
  res.set('Retry-After', '5');
  return res.status(503).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign-in is temporarily unavailable</title></head>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Sign-in is temporarily unavailable</h1>
<p>We could not complete your sign-in just now. Nothing was changed. Please try again in a moment.</p>
<p><a href="${loginUrl.replace(/"/g, '&quot;')}">Back to sign-in</a></p>
</body></html>`);
}

router.get('/:provider/start', (req, res, next) => {
  const { provider } = req.params;
  if (!PROVIDERS.includes(provider)) return next();

  try {
    const standIn = standInStatus(req).enabled;
    const impl = webProvider(provider, { standIn });
    if (!impl) return redirectToWebApp(res, { error: 'provider_not_configured' });

    const state = randomToken();
    const nonce = randomToken();
    const verifier = impl.usesPkce ? randomToken(48) : undefined;

    res.cookie(
      STATE_COOKIE,
      sealState({ provider, state, nonce, verifier, next: sanitizeNext(req.query.next), standIn }),
      { ...stateCookieOptions(req), maxAge: STATE_TTL_MS },
    );
    return res.redirect(302, impl.authorizeUrl({
      state,
      nonce,
      codeChallenge: verifier ? pkceChallenge(verifier) : undefined,
      redirectUri: callbackUrl(req, provider, standIn),
    }));
  } catch (error) {
    logger.error('OAuthWeb', 'Could not start sign-in:', error);
    return redirectToWebApp(res, { error: 'server_error' });
  }
});

// Apple includes the person's name only in the form post of their very first sign-in.
function appleDisplayName(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null;
  try {
    const name = JSON.parse(raw)?.name;
    const full = [name?.firstName, name?.lastName].filter((part) => typeof part === 'string' && part.trim()).join(' ').trim();
    return full ? full.slice(0, 100) : null;
  } catch {
    return null;
  }
}

async function finishSignIn(req, res, provider, { state, code, idToken, providerError, appleUser }) {
  const cookieValue = req.cookies?.[STATE_COOKIE];
  // One attempt per cookie, whatever the outcome.
  res.clearCookie(STATE_COOKIE, stateCookieOptions(req));

  try {
    const attempt = checkState(cookieValue, state, provider);
    if (providerError) {
      throw new OAuthError('access_denied', 'Sign-in was cancelled.');
    }

    const standIn = attempt.standIn === true;
    if (standIn && !standInStatus(req).enabled) {
      throw new OAuthError('provider_not_configured', 'This sign-in method is not available.');
    }
    const impl = webProvider(provider, { standIn });
    if (!impl) throw new OAuthError('provider_not_configured', 'This sign-in method is not available.');

    const token = await impl.idTokenFromCallback({
      code,
      idToken,
      verifier: attempt.verifier,
      redirectUri: callbackUrl(req, provider, standIn),
    });
    const identity = await verifyIdToken(token, {
      provider,
      issuers: impl.issuers,
      audiences: impl.audiences,
      keySet: impl.keySet,
      nonce: attempt.nonce,
      requireNonce: true,
    });
    if (!identity.name) identity.name = appleDisplayName(appleUser);

    const result = await signInWithIdentity(identity, { req, platform: 'web', withExchangeCode: true });
    logger.info('OAuthWeb', `${provider} sign-in completed for user ${result.userId}${result.isNewUser ? ' (new account)' : ''}`);
    return redirectToWebApp(res, { code: result.code, next: sanitizeNext(attempt.next) });
  } catch (error) {
    if (error instanceof OAuthUnavailableError || isServiceUnavailable(error)) {
      logger.warn('OAuthWeb', `${provider} sign-in could not be completed (dependency unavailable):`, error.cause?.message || error.message);
      return sendUnavailable(req, res);
    }
    if (error instanceof OAuthError) {
      logger.warn('OAuthWeb', `${provider} sign-in refused: ${error.code}`);
      return redirectToWebApp(res, { error: error.code });
    }
    logger.error('OAuthWeb', `${provider} sign-in failed:`, error);
    return redirectToWebApp(res, { error: 'server_error' });
  }
}

const asString = (value) => (typeof value === 'string' ? value : undefined);

router.get('/google/callback', (req, res) => finishSignIn(req, res, 'google', {
  state: asString(req.query.state),
  code: asString(req.query.code),
  providerError: asString(req.query.error),
}));

router.post('/apple/callback', (req, res) => finishSignIn(req, res, 'apple', {
  state: asString(req.body?.state),
  code: asString(req.body?.code),
  idToken: asString(req.body?.id_token),
  providerError: asString(req.body?.error),
  appleUser: asString(req.body?.user),
}));

router.post('/exchange', authLimiter, validate(exchangeCodeSchema), async (req, res) => {
  try {
    const { token, isNewUser, notice } = await redeemExchangeCode(req.body.code);
    const sessionData = await getSessionByToken(token);
    if (!sessionData) {
      throw new OAuthError('invalid_code', 'This sign-in link is invalid, has expired or was already used. Please sign in again.');
    }
    setSessionCookie(res, token, sessionData.session.expiresAt);
    return res.json({
      token,
      user: sessionData.user,
      isNewUser,
      ...(notice ? { notice } : {}),
    });
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    if (error instanceof OAuthError) {
      return res.status(error.status).json({ error: { message: error.message, code: error.code.toUpperCase() } });
    }
    logger.error('OAuthWeb', 'Code exchange failed:', error);
    return res.status(500).json({ error: { message: 'Could not complete sign-in' } });
  }
});

// ---- Local stand-in provider -------------------------------------------------

const standInFormSchema = z.object({
  provider: z.enum(['google', 'apple']),
  state: z.string().min(1).max(200),
  nonce: z.string().min(1).max(200),
  code_challenge: z.string().max(200).optional(),
  email: z.string().trim().toLowerCase().email().max(320),
  name: z.string().trim().max(100).optional(),
  email_verified: z.string().optional(),
});

function requireStandIn(req, res, next) {
  if (standInStatus(req).enabled) return next();
  // Indistinguishable from a server that has no such route.
  return res.status(404).json({ error: { message: 'Route not found' } });
}

router.get('/standin/authorize', requireStandIn, (req, res) => {
  const provider = asString(req.query.provider);
  const state = asString(req.query.state);
  const nonce = asString(req.query.nonce);
  if (!PROVIDERS.includes(provider) || !state || !nonce) {
    return res.status(400).json({ error: { message: 'Start sign-in from the app.' } });
  }
  standInPageHeaders(res);
  return res.type('html').send(renderStandInPage({
    provider, state, nonce, codeChallenge: asString(req.query.code_challenge) ?? '',
  }));
});

router.post('/standin/authorize', requireStandIn, (req, res) => {
  const parsed = standInFormSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const provider = PROVIDERS.includes(req.body?.provider) ? req.body.provider : null;
    if (!provider || !asString(req.body?.state) || !asString(req.body?.nonce)) {
      return res.status(400).json({ error: { message: 'Start sign-in from the app.' } });
    }
    standInPageHeaders(res);
    return res.status(400).type('html').send(renderStandInPage({
      provider,
      state: req.body.state,
      nonce: req.body.nonce,
      codeChallenge: asString(req.body.code_challenge) ?? '',
      error: 'Enter a valid email address.',
    }));
  }

  const { provider, state, nonce, email, name } = parsed.data;
  const idToken = issueStandInIdToken({
    provider,
    email,
    name: name || undefined,
    emailVerified: parsed.data.email_verified === 'true',
    nonce,
  });

  if (provider === 'google') {
    // Google-shaped: an authorization code that the callback redeems with its PKCE verifier.
    const code = createStandInCode({ idToken, codeChallenge: parsed.data.code_challenge });
    return res.redirect(302, `/api/oauth/web/google/callback?${new URLSearchParams({ code, state }).toString()}`);
  }

  // Apple-shaped: a form POST carrying the id_token.
  const scriptNonce = crypto.randomBytes(16).toString('base64');
  standInPageHeaders(res, { scriptNonce });
  const [firstName, ...rest] = (name || '').split(' ').filter(Boolean);
  return res.type('html').send(renderStandInFormPost({
    action: '/api/oauth/web/apple/callback',
    scriptNonce,
    fields: {
      state,
      id_token: idToken,
      code: 'standin',
      user: firstName ? JSON.stringify({ name: { firstName, lastName: rest.join(' ') } }) : undefined,
    },
  }));
});

export default router;
