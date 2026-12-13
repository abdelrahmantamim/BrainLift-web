// The building blocks of Google/Apple sign-in, without a database or network:
// id_token verification, the provider key cache, the browser-bound state, and
// the conditions under which the local stand-in may run. The flows themselves
// are covered end to end in test/integration/oauthSignIn.itest.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { OAuthError, OAuthUnavailableError } from '../services/oauth/errors.js';
import { fetchJson, setOAuthFetch } from '../services/oauth/http.js';
import { verifyIdToken } from '../services/oauth/idToken.js';
import { createLocalKeySet, createRemoteKeySet } from '../services/oauth/jwks.js';
import { configuredWebProviders, mobileVerifier, webProvider } from '../services/oauth/providers.js';
import {
  checkState, DEFAULT_NEXT, pkceChallenge, sanitizeNext, sealState, STATE_TTL_MS, unsealState,
} from '../services/oauth/state.js';
import {
  createStandInCode, issueStandInIdToken, redeemStandInCode, standInKeySet, standInStatus,
  STANDIN_AUDIENCE, STANDIN_ISSUER,
} from '../services/oauth/standin.js';
import { getPublicApiUrl, getWebAppUrl } from '../services/oauth/urls.js';

const ISSUER = 'https://accounts.google.com';
const AUDIENCE = 'web-client.apps.example.test';

function makeKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, publicKey, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig' } };
}

const key = makeKey('k1');
const otherKey = makeKey('k1');
const keySet = createLocalKeySet([[key.kid, key.publicKey]]);

const sign = (claims = {}, { signer = key, issuer = ISSUER, audience = AUDIENCE, expiresIn = 600 } = {}) => jwt.sign(
  { sub: 'subject-1', email: 'Person@Example.com', email_verified: true, ...claims },
  signer.privateKey,
  { algorithm: 'RS256', keyid: signer.kid, issuer, audience, ...(expiresIn === null ? {} : { expiresIn }) },
);

const verify = (token, options = {}) => verifyIdToken(token, {
  provider: 'google', issuers: [ISSUER, 'accounts.google.com'], audiences: [AUDIENCE], keySet, ...options,
});

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the token to be refused');
}

const saved = { ...process.env };
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  setOAuthFetch();
  vi.useRealTimers();
});

describe('verifyIdToken', () => {
  it('accepts a correctly signed token and reports the identity from its claims only', async () => {
    const identity = await verify(sign({ name: '  Grace Example ', picture: 'https://images.example.test/p.png', nonce: 'n1' }), { nonce: 'n1', requireNonce: true });
    expect(identity).toEqual({
      provider: 'google',
      sub: 'subject-1',
      email: 'person@example.com',
      emailVerified: true,
      name: 'Grace Example',
      picture: 'https://images.example.test/p.png',
    });
  });

  it('accepts either issuer spelling Google uses and any of our audiences', async () => {
    await expect(verify(sign({}, { issuer: 'accounts.google.com' }))).resolves.toMatchObject({ sub: 'subject-1' });
    await expect(verify(sign({}, { audience: 'ios.example.test' }), { audiences: [AUDIENCE, 'ios.example.test'] })).resolves.toMatchObject({ sub: 'subject-1' });
  });

  it.each([
    ['a different key under the same key id', () => sign({}, { signer: otherKey }), 'bad signature'],
    ['the wrong audience', () => sign({}, { audience: 'another-app.example.test' }), 'wrong audience'],
    ['the wrong issuer', () => sign({}, { issuer: 'https://accounts.evil.example' }), 'wrong issuer'],
    ['an expiry in the past', () => sign({}, { expiresIn: -120 }), 'expired'],
    ['no expiry', () => sign({}, { expiresIn: null }), 'no expiry'],
    ['an issue time in the future', () => sign({ iat: Math.floor(Date.now() / 1000) + 3600 }), 'issued in the future'],
    ['no subject', () => jwt.sign({ email: 'p@example.com' }, key.privateKey, { algorithm: 'RS256', keyid: key.kid, issuer: ISSUER, audience: AUDIENCE, expiresIn: 600 }), 'no subject'],
    ['an unknown key id', () => sign({}, { signer: { ...key, kid: 'k2' } }), 'unknown signing key'],
    ['no key id', () => jwt.sign({ sub: 's' }, key.privateKey, { algorithm: 'RS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: 600 }), 'no key id'],
    ['a symmetric algorithm', () => jwt.sign({ sub: 's' }, key.publicKey.export({ type: 'spki', format: 'pem' }), { algorithm: 'HS256', keyid: key.kid, issuer: ISSUER, audience: AUDIENCE, expiresIn: 600 }), 'unsupported algorithm'],
    ['no signature at all', () => {
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      return `${part({ alg: 'none', kid: key.kid })}.${part({ sub: 's', iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 600 })}.`;
    }, 'unsupported algorithm'],
    ['garbage', () => 'definitely not a token', 'malformed'],
    ['nothing', () => '', 'malformed'],
    ['an absurd length', () => `${'a'.repeat(9000)}.b.c`, 'malformed'],
  ])('refuses a token with %s', async (label, make, reason) => {
    const error = await refusal(verify(make()));
    expect(error).toBeInstanceOf(OAuthError);
    expect(error.code).toBe('invalid_token');
    expect(error.status).toBe(401);
    expect(error.message).toContain(reason);
  });

  it('refuses a payload altered after signing', async () => {
    const [header, payload, signature] = sign().split('.');
    const claims = { ...JSON.parse(Buffer.from(payload, 'base64url').toString()), email: 'victim@example.com' };
    const forged = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
    expect((await refusal(verify(forged))).message).toContain('bad signature');
  });

  it('checks the nonce: must match when given, must exist when required, may be hashed only where allowed', async () => {
    expect((await refusal(verify(sign({ nonce: 'other' }), { nonce: 'n1' }))).message).toContain('nonce mismatch');
    expect((await refusal(verify(sign(), { nonce: 'n1' }))).message).toContain('nonce mismatch');
    expect((await refusal(verify(sign({ nonce: 'n1' }), { requireNonce: true }))).message).toContain('nonce missing');

    const hashed = crypto.createHash('sha256').update('raw-nonce').digest('hex');
    expect((await refusal(verify(sign({ nonce: hashed }), { nonce: 'raw-nonce' }))).message).toContain('nonce mismatch');
    await expect(verify(sign({ nonce: hashed }), { nonce: 'raw-nonce', allowHashedNonce: true })).resolves.toMatchObject({ sub: 'subject-1' });
  });

  it('reports whether the provider verified the address, in either encoding, and never guesses', async () => {
    expect((await verify(sign({ email_verified: 'true' }))).emailVerified).toBe(true);
    for (const value of [false, 'false', 'yes', 1, null]) {
      expect((await verify(sign({ email_verified: value }))).emailVerified).toBe(false);
    }
    const token = jwt.sign({ sub: 's', email: 'p@example.com' }, key.privateKey, { algorithm: 'RS256', keyid: key.kid, issuer: ISSUER, audience: AUDIENCE, expiresIn: 600 });
    expect((await verify(token)).emailVerified).toBe(false);
  });

  it('drops a picture that is not https and an address that is not one', async () => {
    const identity = await verify(sign({ picture: 'javascript:alert(1)', email: 'not-an-address' }));
    expect(identity.picture).toBeNull();
    expect(identity.email).toBeNull();
  });

  it('refuses to verify anything when no client id is configured', async () => {
    const error = await refusal(verify(sign(), { audiences: [] }));
    expect(error.code).toBe('provider_not_configured');
  });

  it('lets a key-set outage through as "unavailable", not as an invalid token', async () => {
    const failing = { getKey: async () => { throw new OAuthUnavailableError(); } };
    const error = await refusal(verify(sign(), { keySet: failing }));
    expect(error).toBeInstanceOf(OAuthUnavailableError);
    expect(error.status).toBe(503);
  });
});

describe('provider key cache', () => {
  const URI = 'https://keys.example.test/certs';
  let calls;
  let respond;

  beforeEach(() => {
    calls = 0;
    respond = () => ({ status: 200, text: async () => JSON.stringify({ keys: [key.jwk] }) });
    setOAuthFetch(async (...args) => { calls += 1; return respond(...args); });
  });

  it('fetches once and serves later lookups from memory', async () => {
    const set = createRemoteKeySet({ uri: URI });
    const [first, second] = await Promise.all([set.getKey('k1'), set.getKey('k1')]);
    expect(first.equals(key.publicKey)).toBe(true);
    expect(second).toBe(first);
    await set.getKey('k1');
    expect(calls).toBe(1);
  });

  it('refetches for an unknown key id (rotation), but not for every forged token', async () => {
    const set = createRemoteKeySet({ uri: URI });
    await set.getKey('k1');
    vi.useFakeTimers({ now: Date.now() + 31_000 });
    const rotated = makeKey('k2');
    respond = () => ({ status: 200, text: async () => JSON.stringify({ keys: [key.jwk, rotated.jwk] }) });

    expect((await set.getKey('k2')).equals(rotated.publicKey)).toBe(true);
    expect(calls).toBe(2);
    for (let attempt = 0; attempt < 25; attempt += 1) expect(await set.getKey(`forged-${attempt}`)).toBeNull();
    expect(calls).toBe(2);
  });

  it('refreshes after its maximum age', async () => {
    const set = createRemoteKeySet({ uri: URI, maxAgeMs: 1000 });
    await set.getKey('k1');
    vi.useFakeTimers({ now: Date.now() + 5000 });
    await set.getKey('k1');
    expect(calls).toBe(2);
  });

  it.each([
    ['the network fails', () => { throw new TypeError('fetch failed'); }],
    ['the provider answers 503', () => ({ status: 503, text: async () => 'unavailable' })],
    ['the answer is not JSON', () => ({ status: 200, text: async () => '<html>' })],
    ['the answer has no usable keys', () => ({ status: 200, text: async () => JSON.stringify({ keys: [{ kty: 'EC', kid: 'k1' }] }) })],
    ['the answer is a client error', () => ({ status: 404, text: async () => '{}' })],
  ])('with nothing cached, fails as "unavailable" when %s', async (label, behaviour) => {
    respond = behaviour;
    const set = createRemoteKeySet({ uri: URI });
    await expect(set.getKey('k1')).rejects.toBeInstanceOf(OAuthUnavailableError);
  });

  it('keeps using keys it already fetched while the provider is down, but never invents one', async () => {
    const set = createRemoteKeySet({ uri: URI, maxAgeMs: 1000 });
    await set.getKey('k1');
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    respond = () => { throw new TypeError('fetch failed'); };

    expect((await set.getKey('k1')).equals(key.publicKey)).toBe(true);
    await expect(set.getKey('k9')).rejects.toBeInstanceOf(OAuthUnavailableError);

    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await expect(set.getKey('k1')).rejects.toBeInstanceOf(OAuthUnavailableError);
  });

  it('gives up on a provider that does not answer in time', async () => {
    process.env.OAUTH_HTTP_TIMEOUT_MS = '50';
    setOAuthFetch((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const started = Date.now();
    await expect(fetchJson(URI)).rejects.toBeInstanceOf(OAuthUnavailableError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses to follow redirects and ignores oversized answers', async () => {
    let seen;
    setOAuthFetch(async (url, init) => { seen = init; return { status: 200, text: async () => `{"pad":"${'x'.repeat(300 * 1024)}"}` }; });
    await expect(fetchJson(URI)).rejects.toBeInstanceOf(OAuthUnavailableError);
    expect(seen.redirect).toBe('error');
  });
});

describe('where to go after sign-in', () => {
  it.each([
    ['/dashboard', '/dashboard'],
    ['/library?tab=recent#top', '/library?tab=recent#top'],
    ['/a/../b', '/b'],
  ])('keeps the in-app path %s', (next, expected) => {
    expect(sanitizeNext(next)).toBe(expected);
  });

  it.each([
    'https://evil.example/', 'http://evil.example', '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example',
    'javascript:alert(1)', 'dashboard', '', ' /dashboard', '/ok\r\nSet-Cookie: x=y', '/tab\there', `/${'a'.repeat(600)}`,
    undefined, null, 42, ['/dashboard'], { path: '/dashboard' },
  ])('replaces %j with the default', (next) => {
    expect(sanitizeNext(next)).toBe(DEFAULT_NEXT);
  });
});

describe('browser-bound state', () => {
  beforeEach(() => { process.env.BETTER_AUTH_SECRET = 'unit-test-secret'; });

  const payload = { provider: 'google', state: 'state-value-1234567890', nonce: 'nonce-value', verifier: 'verifier-value', next: '/library' };

  it('round-trips through the sealed cookie and reveals nothing readable', () => {
    const sealed = sealState(payload);
    for (const value of Object.values(payload)) expect(sealed).not.toContain(value);
    expect(Buffer.from(sealed, 'base64url').toString('latin1')).not.toContain('nonce-value');
    expect(unsealState(sealed)).toMatchObject(payload);
    expect(checkState(sealed, payload.state, 'google')).toMatchObject({ nonce: 'nonce-value', verifier: 'verifier-value', next: '/library' });
  });

  it('seals differently every time', () => {
    expect(sealState(payload)).not.toBe(sealState(payload));
  });

  it('rejects a missing, altered, foreign-key or expired cookie', () => {
    const sealed = sealState(payload);
    const flipped = Buffer.from(sealed, 'base64url');
    flipped[flipped.length - 1] ^= 1;

    for (const value of [undefined, '', 'short', flipped.toString('base64url'), `${sealed}x`, 'A'.repeat(200)]) {
      expect(unsealState(value)).toBeNull();
      expect(() => checkState(value, payload.state, 'google')).toThrow(expect.objectContaining({ code: 'state_missing' }));
    }

    process.env.BETTER_AUTH_SECRET = 'a-different-secret';
    expect(unsealState(sealed)).toBeNull();
    process.env.BETTER_AUTH_SECRET = 'unit-test-secret';

    vi.useFakeTimers({ now: Date.now() + STATE_TTL_MS + 1000 });
    expect(unsealState(sealed)).toBeNull();
  });

  it('rejects a returned state that differs, is absent, or belongs to the other provider', () => {
    const sealed = sealState(payload);
    for (const returned of ['another-state-value-12345', '', undefined, payload.state.slice(0, -1), ['x']]) {
      expect(() => checkState(sealed, returned, 'google')).toThrow(expect.objectContaining({ code: 'state_mismatch' }));
    }
    expect(() => checkState(sealed, payload.state, 'apple')).toThrow(expect.objectContaining({ code: 'state_mismatch' }));
  });

  it('refuses to seal in production without a configured secret', () => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    expect(() => sealState(payload)).toThrow(/BETTER_AUTH_SECRET/);
  });

  it('derives the PKCE challenge as base64url(SHA-256(verifier))', () => {
    // RFC 7636 appendix B
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('provider configuration', () => {
  beforeEach(() => {
    for (const name of Object.keys(process.env)) if (/GOOGLE|APPLE/.test(name)) delete process.env[name];
  });

  it('a web provider exists only when its settings do', () => {
    expect(configuredWebProviders()).toEqual({ google: false, apple: false });
    expect(webProvider('google')).toBeNull();
    expect(webProvider('apple')).toBeNull();
    expect(webProvider('github')).toBeNull();

    process.env.GOOGLE_WEB_CLIENT_ID = 'web.example.test';
    expect(configuredWebProviders().google).toBe(false); // the secret is missing
    process.env.GOOGLE_CLIENT_SECRET = 'not-a-real-secret';
    process.env.APPLE_WEB_CLIENT_ID = 'test.example.web';
    expect(configuredWebProviders()).toEqual({ google: true, apple: true });
    expect(webProvider('google').audiences).toEqual(['web.example.test']);
    expect(webProvider('apple').audiences).toEqual(['test.example.web']);
  });

  it('never puts the client secret in the URL the browser is sent to', () => {
    process.env.GOOGLE_WEB_CLIENT_ID = 'web.example.test';
    process.env.GOOGLE_CLIENT_SECRET = 'not-a-real-secret';
    const url = webProvider('google').authorizeUrl({ state: 's', nonce: 'n', codeChallenge: 'c', redirectUri: 'https://api.example.test/cb' });
    expect(url).not.toContain('not-a-real-secret');
    expect(url).toContain('code_challenge=c');
  });

  it('mobile tokens may be addressed to any of the app\'s client ids, and to nothing when none is set', () => {
    expect(mobileVerifier('google').audiences).toEqual([]);
    process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID = 'ios.example.test';
    process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID = 'android.example.test';
    process.env.GOOGLE_CLIENT_ID = ' ios.example.test ';
    expect(mobileVerifier('google').audiences.sort()).toEqual(['android.example.test', 'ios.example.test']);
    process.env.APPLE_CLIENT_ID = 'test.example.app';
    expect(mobileVerifier('apple').audiences).toEqual(['test.example.app']);
    expect(() => mobileVerifier('github')).toThrow(OAuthError);
  });
});

describe('addresses used in redirects', () => {
  const req = { protocol: 'http', headers: { host: 'localhost:3001' } };

  it('uses the configured origins and ignores values that are not absolute URLs', () => {
    delete process.env.WEB_APP_URL;
    delete process.env.FRONTEND_URL;
    delete process.env.API_PUBLIC_URL;
    delete process.env.SERVER_URL;
    process.env.BASE_URL = '/'; // what some build tools export
    process.env.NODE_ENV = 'development';
    expect(getWebAppUrl()).toBe('http://localhost:5173');
    expect(getPublicApiUrl(req)).toBe('http://localhost:3001');

    process.env.WEB_APP_URL = 'https://app.example.test/';
    process.env.API_PUBLIC_URL = 'https://api.example.test/';
    expect(getWebAppUrl()).toBe('https://app.example.test');
    expect(getPublicApiUrl(req)).toBe('https://api.example.test');
    expect(getPublicApiUrl(req, { fromRequest: true })).toBe('http://localhost:3001');
  });
});

describe('the local stand-in', () => {
  const local = (overrides = {}) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3001' }, ...overrides });

  beforeEach(() => {
    process.env.OAUTH_STANDIN = 'true';
    process.env.NODE_ENV = 'development';
    process.env.WEB_APP_URL = 'http://localhost:5173';
    delete process.env.FRONTEND_URL;
  });

  it('is off unless OAUTH_STANDIN is exactly "true"', () => {
    for (const value of [undefined, '', '1', 'TRUE', 'yes', 'on']) {
      if (value === undefined) delete process.env.OAUTH_STANDIN;
      else process.env.OAUTH_STANDIN = value;
      expect(standInStatus(local())).toEqual({ requested: false, enabled: false });
    }
  });

  it('runs for a request from this machine addressed to localhost', () => {
    expect(standInStatus()).toEqual({ requested: true, enabled: true });
    expect(standInStatus(local()).enabled).toBe(true);
    expect(standInStatus(local({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:3001' } })).enabled).toBe(true);
    expect(standInStatus(local({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: '127.0.0.1:3001' } })).enabled).toBe(true);
  });

  it('refuses in production, whatever else is set', () => {
    process.env.NODE_ENV = 'production';
    expect(standInStatus()).toMatchObject({ requested: true, enabled: false, reason: expect.stringContaining('production') });
    expect(standInStatus(local()).enabled).toBe(false);
  });

  it.each([
    ['https://app.example.test'],
    ['http://192.168.1.20:5173'],
    ['https://localhost.evil.example'],
  ])('refuses when the web app is at %s', (url) => {
    process.env.WEB_APP_URL = url;
    expect(standInStatus(local())).toMatchObject({ enabled: false, reason: expect.stringContaining('not on localhost') });
  });

  it.each([
    ['from another machine', { socket: { remoteAddress: '192.168.1.50' } }],
    ['from a public address', { socket: { remoteAddress: '203.0.113.9' } }],
    ['through a proxy (X-Forwarded-For)', { headers: { host: 'localhost:3001', 'x-forwarded-for': '203.0.113.9' } }],
    ['through a proxy (X-Forwarded-Host)', { headers: { host: 'localhost:3001', 'x-forwarded-host': 'api.example.test' } }],
    ['through a proxy (Forwarded)', { headers: { host: 'localhost:3001', forwarded: 'for=203.0.113.9' } }],
    ['addressed to a public name', { headers: { host: 'api.example.test' } }],
    ['addressed to a look-alike name', { headers: { host: 'localhost.example.test:3001' } }],
    ['without a socket address', { socket: {} }],
  ])('refuses a request %s', (label, overrides) => {
    expect(standInStatus(local(overrides)).enabled).toBe(false);
  });

  it('issues tokens only its own verifier accepts', async () => {
    const token = issueStandInIdToken({ provider: 'google', email: 'Tester@Example.test', name: 'Tester', nonce: 'n1' });
    const options = { provider: 'google', issuers: [STANDIN_ISSUER], audiences: [STANDIN_AUDIENCE], keySet: standInKeySet(), nonce: 'n1', requireNonce: true };

    await expect(verifyIdToken(token, options)).resolves.toMatchObject({ email: 'tester@example.test', emailVerified: true, name: 'Tester' });
    // Stable subject per provider and address, distinct across providers.
    const again = await verifyIdToken(issueStandInIdToken({ provider: 'google', email: 'tester@example.test', nonce: 'n1' }), options);
    const apple = await verifyIdToken(issueStandInIdToken({ provider: 'apple', email: 'tester@example.test', nonce: 'n1' }), options);
    expect(again.sub).toBe((await verifyIdToken(token, options)).sub);
    expect(apple.sub).not.toBe(again.sub);

    // A real provider's verifier has neither this issuer nor this key.
    expect((await refusal(verify(token))).code).toBe('invalid_token');
    expect((await refusal(verifyIdToken(token, { ...options, issuers: [ISSUER], audiences: [AUDIENCE] }))).code).toBe('invalid_token');
  });

  it('its authorization codes are single-use and bound to the PKCE verifier', () => {
    const verifier = 'a-verifier-with-enough-entropy-0123456789';
    const code = createStandInCode({ idToken: 'token-1', codeChallenge: pkceChallenge(verifier) });
    expect(() => redeemStandInCode({ code, verifier: 'wrong' })).toThrow(expect.objectContaining({ code: 'invalid_grant' }));
    // The failed attempt spent the code.
    expect(() => redeemStandInCode({ code, verifier })).toThrow(expect.objectContaining({ code: 'invalid_grant' }));

    const second = createStandInCode({ idToken: 'token-2', codeChallenge: pkceChallenge(verifier) });
    expect(redeemStandInCode({ code: second, verifier })).toBe('token-2');
    expect(() => redeemStandInCode({ code: second, verifier })).toThrow(OAuthError);
    expect(() => redeemStandInCode({ code: 'never-issued', verifier })).toThrow(OAuthError);
  });
});
