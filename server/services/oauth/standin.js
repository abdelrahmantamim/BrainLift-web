/**
 * Local stand-in for Google and Apple sign-in.
 *
 * Real providers cannot redirect to a developer's machine without accounts,
 * consoles and (for Apple) HTTPS. With OAUTH_STANDIN=true the "Continue with
 * Google/Apple" buttons lead to a page served by THIS server, plainly marked
 * as a stand-in, where the tester types an email address and a name. The page
 * then issues an id_token signed with a key generated when the process starts
 * and hands it to the normal callback, so state, nonce, PKCE, signature
 * verification, account resolution and the one-time code exchange all run
 * exactly as they do with a real provider.
 *
 * It can impersonate any address, so it is refused unless all of these hold:
 * NODE_ENV is not production; the request arrived directly (no proxy headers)
 * from this machine; it was addressed to localhost; and the web app it
 * returns to is on localhost too.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import logger from '../../utils/serverLogger.js';
import { getWebAppUrl } from './urls.js';
import { OAuthError } from './errors.js';
import { createLocalKeySet } from './jwks.js';
import { pkceChallenge, randomToken } from './state.js';

// ".invalid" can never be a real host, so these tokens are meaningless anywhere else.
export const STANDIN_ISSUER = 'https://standin.brainlift.invalid';
export const STANDIN_AUDIENCE = 'brainlift-local-standin';
const STANDIN_CODE_TTL_MS = 60 * 1000;

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

let signing = null;
function signingKey() {
  if (!signing) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    signing = { kid: `standin-${crypto.randomBytes(6).toString('hex')}`, publicKey, privateKey };
  }
  return signing;
}

function isLoopback(address) {
  if (typeof address !== 'string') return false;
  const plain = address.startsWith('::ffff:') ? address.slice(7) : address;
  return plain === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

function hostnameOf(hostHeader) {
  if (typeof hostHeader !== 'string') return '';
  const host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.split(':')[0];
}

const reported = new Set();
function report(reason) {
  if (reported.has(reason)) return;
  reported.add(reason);
  logger.warn('OAuthStandIn', `OAUTH_STANDIN is set but the stand-in is refused: ${reason}`);
}

/**
 * Whether the stand-in may serve this request.
 * @param {import('express').Request} [req]  omit to check the process-level conditions only
 * @returns {{ requested: boolean, enabled: boolean, reason?: string }}
 */
export function standInStatus(req) {
  if (process.env.OAUTH_STANDIN !== 'true') return { requested: false, enabled: false };

  const refuse = (reason) => {
    report(reason);
    return { requested: true, enabled: false, reason };
  };

  if (process.env.NODE_ENV === 'production') return refuse('NODE_ENV is "production"');

  let webHost;
  try {
    webHost = new URL(getWebAppUrl()).hostname.toLowerCase();
  } catch {
    return refuse('WEB_APP_URL is not a valid URL');
  }
  if (!LOCAL_HOSTNAMES.has(webHost)) return refuse(`WEB_APP_URL (${webHost}) is not on localhost`);

  if (req) {
    if (!isLoopback(req.socket?.remoteAddress)) return refuse('the request did not come from this machine');
    if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded) {
      return refuse('the request came through a proxy');
    }
    if (!LOCAL_HOSTNAMES.has(hostnameOf(req.headers.host))) return refuse('the request was not addressed to localhost');
  }
  return { requested: true, enabled: true };
}

/** Log once at start-up what OAUTH_STANDIN resulted in. */
export function announceStandIn() {
  const status = standInStatus();
  if (status.enabled) {
    signingKey();
    logger.warn('OAuthStandIn', 'Local stand-in for Google/Apple sign-in is ON (localhost requests only). Never enable this on a deployed server.');
  }
  return status;
}

export function standInKeySet() {
  const { kid, publicKey } = signingKey();
  return createLocalKeySet([[kid, publicKey]]);
}

/** The id_token the stand-in "provider" issues for what the tester typed. */
export function issueStandInIdToken({ provider, email, name, emailVerified = true, nonce }) {
  const { kid, privateKey } = signingKey();
  const address = String(email).trim().toLowerCase();
  const claims = {
    // Stable per (provider, address), like a real provider's account id.
    sub: `standin-${crypto.createHash('sha256').update(`${provider}:${address}`).digest('hex').slice(0, 24)}`,
    email: address,
    email_verified: emailVerified,
    name: name || undefined,
  };
  if (nonce) claims.nonce = nonce;
  return jwt.sign(claims, privateKey, {
    algorithm: 'RS256',
    keyid: kid,
    issuer: STANDIN_ISSUER,
    audience: STANDIN_AUDIENCE,
    expiresIn: 300,
  });
}

// Authorization codes of the Google-shaped flow. Process memory is the right
// place: the stand-in only exists inside one local process.
const pendingCodes = new Map();

export function createStandInCode({ idToken, codeChallenge }) {
  for (const [code, entry] of pendingCodes) if (entry.expiresAt <= Date.now()) pendingCodes.delete(code);
  const code = randomToken(24);
  pendingCodes.set(code, { idToken, codeChallenge: codeChallenge || null, expiresAt: Date.now() + STANDIN_CODE_TTL_MS });
  return code;
}

/** The stand-in's token endpoint: single-use code + PKCE check, like Google's. */
export function redeemStandInCode({ code, verifier }) {
  const entry = pendingCodes.get(code);
  pendingCodes.delete(code);
  if (!entry || entry.expiresAt <= Date.now()) {
    throw new OAuthError('invalid_grant', 'The sign-in response was not accepted. Please try again.', 401);
  }
  if (entry.codeChallenge && (!verifier || pkceChallenge(verifier) !== entry.codeChallenge)) {
    throw new OAuthError('invalid_grant', 'The sign-in response was not accepted. Please try again.', 401);
  }
  return entry.idToken;
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const PAGE_STYLE = `
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #fffbe6; color: #1f1f1f; }
  .stripe { background: repeating-linear-gradient(45deg, #f5c400, #f5c400 14px, #1f1f1f 14px, #1f1f1f 28px); height: 14px; }
  main { max-width: 30rem; margin: 2.5rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .5rem; }
  .tag { display: inline-block; font-weight: 700; letter-spacing: .06em; background: #1f1f1f; color: #f5c400; padding: .2rem .6rem; border-radius: .25rem; }
  p.note { border: 2px dashed #1f1f1f; padding: .75rem 1rem; background: #fff; }
  label { display: block; margin: 1rem 0 .25rem; font-weight: 600; }
  input[type=email], input[type=text] { width: 100%; box-sizing: border-box; padding: .6rem; font: inherit; border: 2px solid #1f1f1f; border-radius: .25rem; }
  .check { display: flex; gap: .5rem; align-items: center; margin-top: 1rem; font-weight: 400; }
  button { margin-top: 1.25rem; padding: .7rem 1.1rem; font: inherit; font-weight: 700; background: #1f1f1f; color: #fff; border: 0; border-radius: .25rem; cursor: pointer; }
`;

/** Headers for the stand-in's own pages: nothing cached, forms may continue to the web app. */
export function standInPageHeaders(res, { scriptNonce } = {}) {
  const webOrigin = new URL(getWebAppUrl()).origin;
  res.set('Cache-Control', 'no-store');
  res.set(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      // The form posts back here and the redirect chain ends at the web app.
      `form-action 'self' ${webOrigin}`,
      scriptNonce ? `script-src 'nonce-${scriptNonce}'` : null,
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].filter(Boolean).join('; '),
  );
}

/** The page where the tester says who they are. Deliberately looks nothing like a real provider. */
export function renderStandInPage({ provider, state, nonce, codeChallenge, error }) {
  const label = provider === 'apple' ? 'Apple' : 'Google';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Local stand-in for ${label} sign-in</title>
<style>${PAGE_STYLE}</style>
</head>
<body data-testid="oauth-standin-page">
<div class="stripe"></div>
<main>
  <p><span class="tag">LOCAL STAND-IN</span></p>
  <h1>This is not ${label}.</h1>
  <p class="note">You are on a test page served by your own BrainLift server. It stands in for
  ${label} sign-in so the flow can be tried without a ${label} account. It exists only on
  localhost and is switched off in production.</p>
  ${error ? `<p role="alert" data-testid="oauth-standin-error"><strong>${escapeHtml(error)}</strong></p>` : ''}
  <form method="post" action="/api/oauth/web/standin/authorize" data-testid="oauth-standin-form">
    <input type="hidden" name="provider" value="${escapeHtml(provider)}">
    <input type="hidden" name="state" value="${escapeHtml(state)}">
    <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
    <label for="standin-email">Email address to sign in as</label>
    <input id="standin-email" name="email" type="email" required autocomplete="off" placeholder="student@example.test" data-testid="oauth-standin-email">
    <label for="standin-name">Name</label>
    <input id="standin-name" name="name" type="text" maxlength="100" autocomplete="off" placeholder="Test Student" data-testid="oauth-standin-name">
    <label class="check"><input type="checkbox" name="email_verified" value="true" checked data-testid="oauth-standin-verified">
      Pretend ${label} has verified this address</label>
    <button type="submit" data-testid="oauth-standin-submit">Continue as this test user</button>
  </form>
</main>
</body>
</html>`;
}

/**
 * Apple answers with a form POST to the callback; so does the stand-in. The
 * page submits itself, with a button for browsers that block the script.
 */
export function renderStandInFormPost({ action, fields, scriptNonce }) {
  const inputs = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n    ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>Local stand-in — returning to BrainLift</title>
<style>${PAGE_STYLE}</style>
</head>
<body data-testid="oauth-standin-return">
<div class="stripe"></div>
<main>
  <p><span class="tag">LOCAL STAND-IN</span></p>
  <h1>Returning to BrainLift…</h1>
  <form id="standin-return" method="post" action="${escapeHtml(action)}">
    ${inputs}
    <button type="submit" data-testid="oauth-standin-continue">Continue</button>
  </form>
</main>
<script nonce="${escapeHtml(scriptNonce)}">document.getElementById('standin-return').submit();</script>
</body>
</html>`;
}
