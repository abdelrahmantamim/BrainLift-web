/**
 * Google / Apple sign-in end to end against a real PostgreSQL database.
 *
 * "Google" and "Apple" here are RSA keys generated in this file: the server's
 * outgoing HTTP (key sets, Google's token endpoint) is replaced by a local
 * function, so nothing touches the network and every token — valid or forged —
 * is signed right here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV = vi.hoisted(() => {
  const env = {
    BETTER_AUTH_SECRET: 'integration-test-secret-not-used-anywhere-else',
    WEB_APP_URL: 'http://localhost:5173',
    API_PUBLIC_URL: 'https://api.example.test',
    GOOGLE_WEB_CLIENT_ID: 'web-client.apps.example.test',
    GOOGLE_CLIENT_SECRET: 'not-a-real-client-secret',
    EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: 'ios-client.apps.example.test',
    APPLE_WEB_CLIENT_ID: 'test.example.brainlift.web',
    APPLE_CLIENT_ID: 'test.example.brainlift',
  };
  Object.assign(process.env, env);
  delete process.env.OAUTH_STANDIN;
  return env;
});

vi.mock('../../services/email.service.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => {}),
  sendWelcomeEmail: vi.fn(async () => {}),
}));

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { resetAllLimiters } from '../../middleware/rateLimiter.middleware.js';
import { setOAuthFetch } from '../../services/oauth/http.js';
import { resetOAuthKeyCaches } from '../../services/oauth/providers.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createAuthTestApp, createTestSession, createTestUser } from '../helpers/auth.js';

const GOOGLE_ISSUER = 'https://accounts.google.com';
const APPLE_ISSUER = 'https://appleid.apple.com';
const CALLBACK = 'http://localhost:5173/auth/callback';

function makeKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, publicKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

const googleKey = makeKey('google-key-1');
const appleKey = makeKey('apple-key-1');
const attackerKey = makeKey('google-key-1'); // same key id, different key

// What the fake provider endpoints do next; reset before every test.
const provider = { down: false, tokenResponse: null, tokenRequests: [], keyFetches: 0 };

function jsonResponse(status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

async function fakeFetch(url, init = {}) {
  if (provider.down) throw new TypeError('fetch failed');
  const target = String(url);
  if (target === 'https://www.googleapis.com/oauth2/v3/certs') {
    provider.keyFetches += 1;
    return jsonResponse(200, { keys: [googleKey.jwk] });
  }
  if (target === 'https://appleid.apple.com/auth/keys') {
    provider.keyFetches += 1;
    return jsonResponse(200, { keys: [appleKey.jwk] });
  }
  if (target === 'https://oauth2.googleapis.com/token') {
    const form = Object.fromEntries(new URLSearchParams(init.body));
    provider.tokenRequests.push(form);
    return provider.tokenResponse ? provider.tokenResponse(form) : jsonResponse(400, { error: 'invalid_grant' });
  }
  throw new Error(`unexpected outbound request to ${target}`);
}

function idToken(claims = {}, { key = googleKey, issuer = GOOGLE_ISSUER, audience = ENV.GOOGLE_WEB_CLIENT_ID, expiresIn = 600, header } = {}) {
  return jwt.sign(
    { sub: `sub-${crypto.randomBytes(6).toString('hex')}`, email_verified: true, ...claims },
    key.privateKey,
    { algorithm: 'RS256', keyid: key.kid, issuer, audience, expiresIn, ...(header ? { header } : {}) },
  );
}

const uniqueEmail = (label = 'oauth') => `${label}-${crypto.randomBytes(5).toString('hex')}@example.test`;

let db;
let app;

/** GET /start, as a browser would: returns what went to the provider and the state cookie. */
async function start(providerName, next) {
  const res = await request(app).get(`/api/oauth/web/${providerName}/start`).query(next === undefined ? {} : { next });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location, 'http://127.0.0.1');
  const cookie = (res.headers['set-cookie'] || []).map((value) => value.split(';')[0]).find((value) => value.startsWith('bl_oauth_state='));
  return { res, location, params: Object.fromEntries(location.searchParams), cookie, rawCookie: (res.headers['set-cookie'] || []).join('\n') };
}

/** The fragment of the redirect back to the web app. */
function landing(res) {
  expect(res.status).toBe(302);
  const [base, fragment = ''] = res.headers.location.split('#');
  expect(base).toBe(CALLBACK);
  return Object.fromEntries(new URLSearchParams(fragment));
}

/** A whole Google web sign-in for `claims`; returns the fragment the web app receives. */
async function googleSignIn(claims, { next, tokenOptions } = {}) {
  const attempt = await start('google', next);
  provider.tokenResponse = () => jsonResponse(200, { id_token: idToken({ nonce: attempt.params.nonce, ...claims }, tokenOptions) });
  const res = await request(app).get('/api/oauth/web/google/callback')
    .set('Cookie', attempt.cookie)
    .query({ code: 'auth-code-from-google', state: attempt.params.state });
  return { attempt, res, fragment: landing(res) };
}

async function appleSignIn(claims, { tokenOptions, user } = {}) {
  const attempt = await start('apple');
  const token = idToken({ nonce: attempt.params.nonce, ...claims }, { key: appleKey, issuer: APPLE_ISSUER, audience: ENV.APPLE_WEB_CLIENT_ID, ...tokenOptions });
  const res = await request(app).post('/api/oauth/web/apple/callback')
    .set('Cookie', attempt.cookie)
    .set('Origin', 'https://appleid.apple.com')
    .type('form')
    .send({ state: attempt.params.state, code: 'apple-code', id_token: token, ...(user ? { user: JSON.stringify(user) } : {}) });
  return { attempt, res, fragment: landing(res) };
}

const exchange = (code) => request(app).post('/api/oauth/web/exchange').send({ code });
const whoami = (token) => request(app).get('/api/protected/whoami').set(authHeader(token));

async function userByEmail(email) {
  const { rows } = await db.pool.query('SELECT id, email, name, role, "emailVerified" FROM "user" WHERE lower(email) = lower($1)', [email]);
  return rows;
}

async function accountsOf(userId) {
  const { rows } = await db.pool.query('SELECT "providerId", "accountId" FROM account WHERE "userId" = $1 ORDER BY "providerId"', [userId]);
  return rows;
}

async function userCount() {
  const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM "user"');
  return rows[0].n;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  setOAuthFetch(fakeFetch);
  app = await createAuthTestApp();
});

afterAll(async () => {
  setOAuthFetch();
  await closePool();
  await db?.drop();
});

beforeEach(async () => {
  await resetAllLimiters();
  resetOAuthKeyCaches();
  Object.assign(provider, { down: false, tokenResponse: null, tokenRequests: [], keyFetches: 0 });
  Object.assign(process.env, ENV);
  delete process.env.OAUTH_STANDIN;
});

describe('GET /api/auth/providers', () => {
  it('reports the configured providers, and none when their settings are missing', async () => {
    expect((await request(app).get('/api/auth/providers')).body).toEqual({ google: true, apple: true, standIn: false });

    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.APPLE_WEB_CLIENT_ID;
    expect((await request(app).get('/api/auth/providers')).body).toEqual({ google: false, apple: false, standIn: false });

    const res = await request(app).get('/api/oauth/web/google/start');
    expect(landing(res)).toEqual({ error: 'provider_not_configured' });
  });
});

describe('Google on the web', () => {
  it('start sends the browser to Google with state, nonce and a PKCE challenge, bound by an httpOnly cookie', async () => {
    const { location, params, rawCookie, cookie } = await start('google', '/library?tab=recent');

    expect(`${location.origin}${location.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(params).toMatchObject({
      client_id: ENV.GOOGLE_WEB_CLIENT_ID,
      redirect_uri: 'https://api.example.test/api/oauth/web/google/callback',
      response_type: 'code',
      code_challenge_method: 'S256',
    });
    expect(params.scope.split(' ')).toEqual(expect.arrayContaining(['openid', 'email']));
    expect(params.state.length).toBeGreaterThanOrEqual(32);
    expect(params.nonce.length).toBeGreaterThanOrEqual(32);
    expect(params.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rawCookie).toMatch(/HttpOnly/i);
    expect(rawCookie).toMatch(/Path=\/api\/oauth\/web/i);
    // Nothing the provider (or the address bar) sees is in the cookie in clear.
    for (const secret of [params.state, params.nonce]) expect(cookie).not.toContain(secret);
    expect(location.search).not.toContain(ENV.GOOGLE_CLIENT_SECRET);
  });

  it('a new person: callback → one-time code → session, with no token in any URL', async () => {
    const email = uniqueEmail('new');
    const { attempt, res, fragment } = await googleSignIn({ email, name: 'Grace Example', picture: 'https://images.example.test/g.png' }, { next: '/library?tab=recent' });

    expect(Object.keys(fragment).sort()).toEqual(['code', 'next']);
    expect(fragment.next).toBe('/library?tab=recent');
    expect(res.headers['set-cookie'].join('\n')).toMatch(/bl_oauth_state=;/);

    // The code was redeemed with this server's secret and the PKCE verifier for the challenge sent out.
    expect(provider.tokenRequests).toHaveLength(1);
    const sent = provider.tokenRequests[0];
    expect(sent).toMatchObject({
      grant_type: 'authorization_code',
      code: 'auth-code-from-google',
      client_id: ENV.GOOGLE_WEB_CLIENT_ID,
      client_secret: ENV.GOOGLE_CLIENT_SECRET,
      redirect_uri: 'https://api.example.test/api/oauth/web/google/callback',
    });
    expect(crypto.createHash('sha256').update(sent.code_verifier).digest('base64url')).toBe(attempt.params.code_challenge);

    const [user] = await userByEmail(email);
    expect(user).toMatchObject({ name: 'Grace Example', role: 'user', emailVerified: true });
    expect(await accountsOf(user.id)).toEqual([{ providerId: 'google', accountId: expect.stringMatching(/^sub-/) }]);
    const { rows: profiles } = await db.pool.query('SELECT id::text, student_type, avatar_url FROM profiles WHERE id = $1', [user.id]);
    // No study level yet: the app asks for it.
    expect(profiles).toEqual([{ id: user.id, student_type: null, avatar_url: 'https://images.example.test/g.png' }]);

    // The session token is nowhere in the redirect; only the code's hash is stored.
    const { rows: sessions } = await db.pool.query('SELECT token, platform FROM session WHERE "userId" = $1', [user.id]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].platform).toBe('web');
    expect(res.headers.location).not.toContain(sessions[0].token);
    const { rows: codes } = await db.pool.query('SELECT code_hash FROM oauth_exchange_codes WHERE user_id = $1', [user.id]);
    expect(codes).toEqual([{ code_hash: crypto.createHash('sha256').update(fragment.code).digest('hex') }]);

    const exchanged = await exchange(fragment.code);
    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toEqual({
      token: sessions[0].token,
      user: expect.objectContaining({ id: user.id, email, role: 'user', student_type: null, emailVerified: true }),
      isNewUser: true,
    });
    expect(exchanged.headers['set-cookie'].join('\n')).toContain('better-auth.session_token=');
    expect((await whoami(exchanged.body.token)).body).toMatchObject({ userId: user.id, role: 'user' });
  });

  it('a one-time code works exactly once, and not after it has expired', async () => {
    const first = await googleSignIn({ email: uniqueEmail('once') });
    expect((await exchange(first.fragment.code)).status).toBe(200);

    const replay = await exchange(first.fragment.code);
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('INVALID_CODE');
    expect(replay.body.token).toBeUndefined();

    const second = await googleSignIn({ email: uniqueEmail('late') });
    await db.pool.query(`UPDATE oauth_exchange_codes SET expires_at = NOW() - INTERVAL '1 second' WHERE used_at IS NULL`);
    expect((await exchange(second.fragment.code)).status).toBe(400);

    expect((await exchange('made-up-code-that-was-never-issued-000000000')).status).toBe(400);
    expect((await request(app).post('/api/oauth/web/exchange').send({})).status).toBe(400);
  });

  it('of two simultaneous exchanges of one code, exactly one gets the session', async () => {
    const { fragment } = await googleSignIn({ email: uniqueEmail('race') });
    const results = await Promise.all(Array.from({ length: 6 }, () => exchange(fragment.code)));
    expect(results.map((res) => res.status).sort()).toEqual([200, 400, 400, 400, 400, 400]);
  });

  it('the same Google account signs in to the same user again', async () => {
    const email = uniqueEmail('again');
    const sub = `sub-${crypto.randomBytes(6).toString('hex')}`;
    const first = (await exchange((await googleSignIn({ email, sub })).fragment.code)).body;
    const again = (await exchange((await googleSignIn({ email, sub })).fragment.code)).body;

    expect(first.isNewUser).toBe(true);
    expect(again.isNewUser).toBe(false);
    expect(again.user.id).toBe(first.user.id);
    expect(again.token).not.toBe(first.token);
    expect(await userByEmail(email)).toHaveLength(1);
    expect(await accountsOf(first.user.id)).toHaveLength(1);
    // The key set was fetched once and reused.
    expect(provider.keyFetches).toBe(1);
  });

  it('two simultaneous first sign-ins of one identity create one account', async () => {
    const email = uniqueEmail('twins');
    const sub = `sub-${crypto.randomBytes(6).toString('hex')}`;
    const attempts = await Promise.all([start('google'), start('google'), start('google')]);
    provider.tokenResponse = (form) => {
      const attempt = attempts.find((candidate) => crypto.createHash('sha256').update(form.code_verifier).digest('base64url') === candidate.params.code_challenge);
      return jsonResponse(200, { id_token: idToken({ email, sub, nonce: attempt.params.nonce }) });
    };
    const results = await Promise.all(attempts.map((attempt) => request(app).get('/api/oauth/web/google/callback')
      .set('Cookie', attempt.cookie).query({ code: 'c', state: attempt.params.state })));

    for (const res of results) expect(landing(res).code).toEqual(expect.any(String));
    const users = await userByEmail(email);
    expect(users).toHaveLength(1);
    expect(await accountsOf(users[0].id)).toHaveLength(1);
  });

  it.each([
    ['an absolute URL', 'https://evil.example/phish'],
    ['a protocol-relative URL', '//evil.example/phish'],
    ['a backslash trick', '/\\evil.example'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a relative path', 'dashboard'],
  ])('next is replaced by the default when it is %s', async (label, next) => {
    const { fragment } = await googleSignIn({ email: uniqueEmail('next') }, { next });
    expect(fragment.next).toBe('/dashboard');
  });
});

describe('a callback is only honoured for the browser that started it', () => {
  const callback = (query, cookie) => {
    const call = request(app).get('/api/oauth/web/google/callback').query(query);
    return cookie ? call.set('Cookie', cookie) : call;
  };

  beforeEach(() => {
    provider.tokenResponse = () => { throw new Error('the code must not be redeemed'); };
  });

  it('refuses a callback without the state cookie', async () => {
    const attempt = await start('google');
    const before = await userCount();
    expect(landing(await callback({ code: 'c', state: attempt.params.state }))).toEqual({ error: 'state_missing' });
    expect(provider.tokenRequests).toHaveLength(0);
    expect(await userCount()).toBe(before);
  });

  it('refuses a state that does not match the cookie (a sign-in started in another browser)', async () => {
    const victim = await start('google');
    const attacker = await start('google');
    expect(landing(await callback({ code: 'c', state: attacker.params.state }, victim.cookie))).toEqual({ error: 'state_mismatch' });
    expect(landing(await callback({ code: 'c' }, victim.cookie))).toEqual({ error: 'state_mismatch' });
    expect(provider.tokenRequests).toHaveLength(0);
  });

  it('refuses a tampered cookie and a cookie made for the other provider', async () => {
    const attempt = await start('google');
    const tampered = `${attempt.cookie.slice(0, -4)}AAAA`;
    expect(landing(await callback({ code: 'c', state: attempt.params.state }, tampered))).toEqual({ error: 'state_missing' });

    const apple = await start('apple');
    expect(landing(await callback({ code: 'c', state: apple.params.state }, apple.cookie))).toEqual({ error: 'state_mismatch' });
    expect(provider.tokenRequests).toHaveLength(0);
  });

  it('a cookie is good for one callback only', async () => {
    const email = uniqueEmail('single');
    const { attempt } = await googleSignIn({ email });
    // The browser was told to delete the cookie; a replay of the same callback
    // with a copy of it gets a fresh code only if Google accepts the old
    // authorization code again — which it does not.
    provider.tokenResponse = () => jsonResponse(400, { error: 'invalid_grant' });
    const replay = await callback({ code: 'auth-code-from-google', state: attempt.params.state }, attempt.cookie);
    expect(landing(replay)).toEqual({ error: 'invalid_grant' });
  });

  it('passes on a cancellation without creating anything', async () => {
    const attempt = await start('google');
    const before = await userCount();
    expect(landing(await callback({ error: 'access_denied', state: attempt.params.state }, attempt.cookie))).toEqual({ error: 'access_denied' });
    expect(await userCount()).toBe(before);
  });
});

describe('a token is accepted only if everything about it checks out', () => {
  const cases = [
    ['signed by someone else under the same key id', (nonce, email) => idToken({ email, nonce }, { key: attackerKey })],
    ['issued for a different app (wrong audience)', (nonce, email) => idToken({ email, nonce }, { audience: 'someone-elses-client.apps.example.test' })],
    ['issued for the mobile client, not the web client', (nonce, email) => idToken({ email, nonce }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID })],
    ['from a different issuer', (nonce, email) => idToken({ email, nonce }, { issuer: 'https://accounts.evil.example' })],
    ['an Apple token presented as Google', (nonce, email) => idToken({ email, nonce }, { key: appleKey, issuer: APPLE_ISSUER, audience: ENV.GOOGLE_WEB_CLIENT_ID })],
    ['expired', (nonce, email) => idToken({ email, nonce }, { expiresIn: -3600 })],
    ['carrying another attempt\'s nonce', (nonce, email) => idToken({ email, nonce: 'nonce-from-some-other-attempt' })],
    ['carrying no nonce', (nonce, email) => idToken({ email })],
    ['unsigned (alg none)', (nonce, email) => {
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      return `${part({ alg: 'none', typ: 'JWT', kid: googleKey.kid })}.${part({ iss: GOOGLE_ISSUER, aud: ENV.GOOGLE_WEB_CLIENT_ID, sub: 's', email, email_verified: true, nonce, iat: now, exp: now + 600 })}.`;
    }],
    ['HMAC-signed with the public key as the secret', (nonce, email) => {
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const body = `${part({ alg: 'HS256', typ: 'JWT', kid: googleKey.kid })}.${part({ iss: GOOGLE_ISSUER, aud: ENV.GOOGLE_WEB_CLIENT_ID, sub: 's', email, email_verified: true, nonce, iat: now, exp: now + 600 })}`;
      const secret = googleKey.publicKey.export({ type: 'spki', format: 'pem' });
      return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
    }],
    ['with a key id the provider does not have', (nonce, email) => idToken({ email, nonce }, { key: { ...googleKey, kid: 'unknown-key' } })],
    ['with a payload altered after signing', (nonce, email) => {
      const [header, payload, signature] = idToken({ email: 'someone@example.test', nonce }).split('.');
      const claims = { ...JSON.parse(Buffer.from(payload, 'base64url').toString()), email };
      return `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
    }],
    ['without a subject', (nonce, email) => jwt.sign({ email, email_verified: true, nonce }, googleKey.privateKey, {
      algorithm: 'RS256', keyid: googleKey.kid, issuer: GOOGLE_ISSUER, audience: ENV.GOOGLE_WEB_CLIENT_ID, expiresIn: 600,
    })],
    ['without an expiry', (nonce, email) => jwt.sign({ sub: 's', email, email_verified: true, nonce }, googleKey.privateKey, {
      algorithm: 'RS256', keyid: googleKey.kid, issuer: GOOGLE_ISSUER, audience: ENV.GOOGLE_WEB_CLIENT_ID,
    })],
    ['not a token at all', () => 'not.a.jwt'],
  ];

  it.each(cases)('web: refuses a token %s', async (label, makeToken) => {
    const email = uniqueEmail('forged');
    const attempt = await start('google');
    provider.tokenResponse = () => jsonResponse(200, { id_token: makeToken(attempt.params.nonce, email) });
    const res = await request(app).get('/api/oauth/web/google/callback').set('Cookie', attempt.cookie).query({ code: 'c', state: attempt.params.state });

    expect(landing(res)).toEqual({ error: 'invalid_token' });
    expect(await userByEmail(email)).toHaveLength(0);
  });

  it.each(cases.filter(([label]) => !/nonce|mobile client/.test(label)))('mobile: refuses a token %s', async (label, makeToken) => {
    const email = uniqueEmail('forged');
    const res = await request(app).post('/api/oauth/google/mobile').send({ idToken: makeToken(undefined, email) });

    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ message: 'Invalid Google ID token', code: 'INVALID_TOKEN' });
    expect(res.body.token).toBeUndefined();
    expect(await userByEmail(email)).toHaveLength(0);
  });

  it('refuses an address the provider has not verified, and creates or links nothing', async () => {
    const existing = await createTestUser(db.pool, { password: 'correct horse 42' });
    for (const email of [uniqueEmail('unverified'), existing.email]) {
      for (const flag of [false, 'false', undefined]) {
        const claims = { email, email_verified: flag };
        if (flag === undefined) delete claims.email_verified;
        const attempt = await start('google');
        provider.tokenResponse = () => jsonResponse(200, {
          id_token: jwt.sign({ sub: 'unverified-sub', nonce: attempt.params.nonce, ...claims }, googleKey.privateKey, {
            algorithm: 'RS256', keyid: googleKey.kid, issuer: GOOGLE_ISSUER, audience: ENV.GOOGLE_WEB_CLIENT_ID, expiresIn: 600,
          }),
        });
        const res = await request(app).get('/api/oauth/web/google/callback').set('Cookie', attempt.cookie).query({ code: 'c', state: attempt.params.state });
        expect(landing(res)).toEqual({ error: 'email_not_verified' });
      }
    }
    expect(await accountsOf(existing.id)).toEqual([{ providerId: 'credential', accountId: existing.id }]);
    expect((await whoami(existing.token)).status).toBe(200);
    const { rows } = await db.pool.query(`SELECT 1 FROM account WHERE "accountId" = 'unverified-sub'`);
    expect(rows).toHaveLength(0);
  });
});

describe('an existing password account with the same address', () => {
  it('never-verified address: links, verifies, removes the password, ends every session and says so', async () => {
    // Anyone could have created this account for somebody else's address.
    const squatter = await createTestUser(db.pool, { email: uniqueEmail('Victim').toUpperCase(), password: 'squatter password 1' });
    const otherDevice = await createTestSession(db.pool, squatter.id, { platform: 'mobile' });
    const { rows: stored } = await db.pool.query('SELECT email FROM "user" WHERE id = $1', [squatter.id]);

    const { fragment } = await googleSignIn({ email: stored[0].email.toUpperCase(), sub: 'google-sub-of-real-owner' });
    const exchanged = await exchange(fragment.code);

    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ isNewUser: false, notice: 'password_reset_required', user: { id: squatter.id, emailVerified: true } });

    // Same account (study data stays), now provably the owner's.
    expect(await userByEmail(stored[0].email)).toEqual([expect.objectContaining({ id: squatter.id, emailVerified: true, role: 'user' })]);
    expect(await accountsOf(squatter.id)).toEqual([{ providerId: 'google', accountId: 'google-sub-of-real-owner' }]);

    // Whoever set the password is out: every earlier session is gone and the password is dead.
    expect((await whoami(squatter.token)).status).toBe(401);
    expect((await whoami(otherDevice.token)).status).toBe(401);
    const { rows: sessions } = await db.pool.query('SELECT token FROM session WHERE "userId" = $1', [squatter.id]);
    expect(sessions).toEqual([{ token: exchanged.body.token }]);
    const signIn = await request(app).post('/api/auth/sign-in/email').send({ email: squatter.email, password: 'squatter password 1' });
    expect(signIn.status).toBe(400);

    const { rows: events } = await db.pool.query(
      `SELECT event_type, details FROM security_events WHERE user_id = $1 AND event_type = 'oauth_link_password_removed'`, [squatter.id],
    );
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ provider: 'google', sessionsRevoked: 2 });

    // The notice is given once; later sign-ins are ordinary.
    const later = await exchange((await googleSignIn({ email: stored[0].email, sub: 'google-sub-of-real-owner' })).fragment.code);
    expect(later.body.notice).toBeUndefined();
    expect(later.body.user.id).toBe(squatter.id);
  });

  it('already-verified address: links and keeps the password and the sessions', async () => {
    const owner = await createTestUser(db.pool, { password: 'owner password 1', emailVerified: true });

    const exchanged = await exchange((await googleSignIn({ email: owner.email, sub: 'google-sub-of-owner' })).fragment.code);
    expect(exchanged.body).toMatchObject({ isNewUser: false, user: { id: owner.id } });
    expect(exchanged.body.notice).toBeUndefined();

    expect((await accountsOf(owner.id)).map((row) => row.providerId)).toEqual(['credential', 'google']);
    expect((await whoami(owner.token)).status).toBe(200);
    expect((await request(app).post('/api/auth/sign-in/email').send({ email: owner.email, password: 'owner password 1' })).status).toBe(200);
  });

  it('the role of the existing account is untouched by linking', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', emailVerified: true });
    const exchanged = await exchange((await googleSignIn({ email: admin.email, role: 'user', sub: 'google-sub-of-admin' })).fragment.code);
    expect(exchanged.body.user).toMatchObject({ id: admin.id, role: 'admin' });

    const fresh = await exchange((await googleSignIn({ email: uniqueEmail('wannabe'), role: 'admin', isAdmin: true })).fragment.code);
    expect(fresh.body.user.role).toBe('user');
  });
});

describe('Apple on the web', () => {
  it('start asks Apple for a form post carrying the id_token', async () => {
    const { location, params } = await start('apple');
    expect(`${location.origin}${location.pathname}`).toBe('https://appleid.apple.com/auth/authorize');
    expect(params).toMatchObject({
      client_id: ENV.APPLE_WEB_CLIENT_ID,
      redirect_uri: 'https://api.example.test/api/oauth/web/apple/callback',
      response_type: 'code id_token',
      response_mode: 'form_post',
    });
    expect(params.state).toEqual(expect.any(String));
    expect(params.nonce).toEqual(expect.any(String));
  });

  it('signs a new person in from the cross-site form post, using the name Apple sends once', async () => {
    const email = uniqueEmail('apple');
    const { fragment } = await appleSignIn(
      { email, email_verified: 'true', sub: 'apple-sub-1' },
      { user: { name: { firstName: 'Alan', lastName: 'Example' } } },
    );
    const exchanged = await exchange(fragment.code);

    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ isNewUser: true, user: { email, name: 'Alan Example', emailVerified: true } });
    expect(await accountsOf(exchanged.body.user.id)).toEqual([{ providerId: 'apple', accountId: 'apple-sub-1' }]);

    // Later sign-ins carry no address at all; the link is enough.
    const again = await exchange((await appleSignIn({ sub: 'apple-sub-1' })).fragment.code);
    expect(again.body).toMatchObject({ isNewUser: false, user: { id: exchanged.body.user.id } });
  });

  it('refuses a form post with a wrong state, a Google token, or no token', async () => {
    const attempt = await start('apple');
    const post = (body) => request(app).post('/api/oauth/web/apple/callback').set('Cookie', attempt.cookie).type('form').send(body);

    expect(landing(await post({ state: 'wrong', id_token: 'x' }))).toEqual({ error: 'state_mismatch' });

    const second = await start('apple');
    const googleToken = idToken({ email: uniqueEmail('x'), nonce: second.params.nonce });
    const res = await request(app).post('/api/oauth/web/apple/callback').set('Cookie', second.cookie).type('form')
      .send({ state: second.params.state, id_token: googleToken });
    expect(landing(res)).toEqual({ error: 'invalid_token' });

    const third = await start('apple');
    const none = await request(app).post('/api/oauth/web/apple/callback').set('Cookie', third.cookie).type('form').send({ state: third.params.state });
    expect(landing(none)).toEqual({ error: 'invalid_token' });
  });

  it('an unlinked Apple identity without an address cannot sign in', async () => {
    const { fragment } = await appleSignIn({ sub: 'apple-sub-without-email' });
    expect(fragment).toEqual({ error: 'email_required' });
  });
});

describe('when the provider cannot be reached', () => {
  it('web: 503 + Retry-After, nothing created, and the next attempt works', async () => {
    const email = uniqueEmail('outage');
    const before = await userCount();

    // The key set cannot be fetched.
    let attempt = await start('google');
    provider.tokenResponse = () => jsonResponse(200, { id_token: idToken({ email, nonce: attempt.params.nonce }) });
    provider.down = true;
    let res = await request(app).get('/api/oauth/web/google/callback').set('Cookie', attempt.cookie).query({ code: 'c', state: attempt.params.state });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('temporarily unavailable');

    // The token endpoint answers 500.
    provider.down = false;
    attempt = await start('google');
    provider.tokenResponse = () => jsonResponse(500, { error: 'backend_error' });
    res = await request(app).get('/api/oauth/web/google/callback').set('Cookie', attempt.cookie).set('Accept', 'application/json')
      .query({ code: 'c', state: attempt.params.state });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });

    expect(await userCount()).toBe(before);
    expect(await userByEmail(email)).toHaveLength(0);

    const { fragment } = await googleSignIn({ email });
    expect((await exchange(fragment.code)).status).toBe(200);
  });

  it('mobile: 503 with the retryable envelope, never "invalid token"', async () => {
    provider.down = true;
    const res = await request(app).post('/api/oauth/google/mobile')
      .send({ idToken: idToken({ email: uniqueEmail('m') }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID }) });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
    expect(res.headers['retry-after']).toBe('5');
  });

  it('a slow provider is given up on after the configured timeout', async () => {
    process.env.OAUTH_HTTP_TIMEOUT_MS = '150';
    setOAuthFetch((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    try {
      const started = Date.now();
      const res = await request(app).post('/api/oauth/google/mobile')
        .send({ idToken: idToken({ email: uniqueEmail('slow') }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID }) });
      expect(res.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      delete process.env.OAUTH_HTTP_TIMEOUT_MS;
      setOAuthFetch(fakeFetch);
    }
  });
});

describe('mobile sign-in endpoints', () => {
  it.each([
    ['/api/oauth/google/mobile'],
    ['/api/oauth/google'],
  ])('POST %s: a Google token for the app\'s client id yields a working session', async (path) => {
    const email = uniqueEmail('mobile');
    const token = idToken({ email, name: 'Mobile Person', sub: `m-${email}` }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID });

    const res = await request(app).post(path).set('User-Agent', 'BrainLift/1.0 (Expo; iOS)')
      // Whatever else the client claims about the user is ignored.
      .send({ idToken: token, user: { email: 'admin@example.test', id: 'forged' }, email: 'admin@example.test', role: 'admin' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      isNewUser: true,
      user: { email, name: 'Mobile Person', role: 'user', hasOAuthAccount: true, authMethod: 'google' },
    });
    expect(res.body.token).toBe(res.body.sessionToken);
    // A session token, not a JWT.
    expect(res.body.token.split('.')).toHaveLength(1);
    const { rows } = await db.pool.query('SELECT "userId" FROM session WHERE token = $1', [res.body.token]);
    expect(rows).toEqual([{ userId: res.body.user.id }]);

    expect((await whoami(res.body.token)).body).toMatchObject({ userId: res.body.user.id, email, role: 'user' });
    expect(await userByEmail('admin@example.test')).toHaveLength(0);

    const again = await request(app).post(path).send({ idToken: idToken({ email, sub: `m-${email}` }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID }) });
    expect(again.body).toMatchObject({ isNewUser: false, user: { id: res.body.user.id } });

    // Signing out ends it like any other session.
    expect((await request(app).post('/api/auth/sign-out').set(authHeader(res.body.token))).status).toBe(200);
    expect((await whoami(res.body.token)).status).toBe(401);
  });

  it('POST /api/oauth/apple/mobile: accepts the app\'s token with the hashed nonce Apple echoes', async () => {
    const email = uniqueEmail('applemobile');
    const rawNonce = crypto.randomBytes(16).toString('hex');
    const token = idToken(
      { email, email_verified: 'true', sub: 'apple-mobile-sub', nonce: crypto.createHash('sha256').update(rawNonce).digest('hex') },
      { key: appleKey, issuer: APPLE_ISSUER, audience: ENV.APPLE_CLIENT_ID },
    );

    const wrongNonce = await request(app).post('/api/oauth/apple/mobile').send({ identityToken: token, nonce: 'some-other-nonce' });
    expect(wrongNonce.status).toBe(401);
    expect(wrongNonce.body.error.message).toBe('Invalid Apple identity token');

    const res = await request(app).post('/api/oauth/apple/mobile')
      .send({ identityToken: token, nonce: rawNonce, fullName: { givenName: 'Ada', familyName: 'Example' }, email: 'forged@example.test' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isNewUser: true, user: { email, name: 'Ada Example', authMethod: 'apple' } });
    expect((await whoami(res.body.token)).status).toBe(200);
    expect(await userByEmail('forged@example.test')).toHaveLength(0);
  });

  it('asks for the token when it is missing', async () => {
    const google = await request(app).post('/api/oauth/google/mobile').send({});
    expect(google.status).toBe(400);
    expect(google.body.error.message).toBe('Google ID token is required');
    const apple = await request(app).post('/api/oauth/apple/mobile').send({});
    expect(apple.status).toBe(400);
    expect(apple.body.error.message).toBe('Identity token is required');
  });

  it('applies the same account rules as the web flow', async () => {
    const squatter = await createTestUser(db.pool, { password: 'squatter password 1' });
    const res = await request(app).post('/api/oauth/google/mobile')
      .send({ idToken: idToken({ email: squatter.email, sub: 'mobile-owner' }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID }) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isNewUser: false, notice: 'password_reset_required', user: { id: squatter.id } });
    expect((await whoami(squatter.token)).status).toBe(401);

    const unverified = await request(app).post('/api/oauth/google/mobile')
      .send({ idToken: idToken({ email: uniqueEmail('nv'), email_verified: false }, { audience: ENV.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID }) });
    expect(unverified.status).toBe(403);
    expect(unverified.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('the local stand-in provider', () => {
  const enable = () => { process.env.OAUTH_STANDIN = 'true'; };

  async function standInSignIn(providerName, { email, name = 'Stand In', verified = true }) {
    const attempt = await start(providerName);
    expect(attempt.location.pathname).toBe('/api/oauth/web/standin/authorize');

    const page = await request(app).get(`${attempt.location.pathname}${attempt.location.search}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('data-testid="oauth-standin-page"');
    expect(page.text).toMatch(/not (Google|Apple)/i);

    const submitted = await request(app).post('/api/oauth/web/standin/authorize').type('form').send({
      provider: providerName,
      state: attempt.params.state,
      nonce: attempt.params.nonce,
      code_challenge: attempt.params.code_challenge ?? '',
      email,
      name,
      ...(verified ? { email_verified: 'true' } : {}),
    });

    if (providerName === 'google') {
      expect(submitted.status).toBe(302);
      const back = new URL(submitted.headers.location, 'http://127.0.0.1');
      expect(back.pathname).toBe('/api/oauth/web/google/callback');
      return request(app).get(`${back.pathname}${back.search}`).set('Cookie', attempt.cookie);
    }
    // Apple-shaped: an auto-submitting form post back to the callback.
    expect(submitted.status).toBe(200);
    const fields = Object.fromEntries([...submitted.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)]
      .map(([, key, value]) => [key, value.replace(/&quot;/g, '"').replace(/&amp;/g, '&')]));
    return request(app).post('/api/oauth/web/apple/callback').set('Cookie', attempt.cookie).type('form').send(fields);
  }

  it('is off unless asked for', async () => {
    expect((await request(app).get('/api/auth/providers')).body.standIn).toBe(false);
    expect((await request(app).get('/api/oauth/web/standin/authorize').query({ provider: 'google', state: 's', nonce: 'n' })).status).toBe(404);
  });

  it.each(['google', 'apple'])('when on, a %s-shaped sign-in goes through the real callback, verification and exchange', async (providerName) => {
    enable();
    delete process.env.GOOGLE_WEB_CLIENT_ID;
    delete process.env.APPLE_WEB_CLIENT_ID;
    expect((await request(app).get('/api/auth/providers')).body).toEqual({ google: true, apple: true, standIn: true });

    const email = uniqueEmail(`standin-${providerName}`);
    const fragment = landing(await standInSignIn(providerName, { email, name: 'Local Tester' }));
    const exchanged = await exchange(fragment.code);

    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ isNewUser: true, user: { email, name: 'Local Tester', emailVerified: true } });
    expect((await whoami(exchanged.body.token)).status).toBe(200);
    expect((await accountsOf(exchanged.body.user.id))[0].providerId).toBe(providerName);
    // Nothing went out to a real provider.
    expect(provider.keyFetches).toBe(0);
    expect(provider.tokenRequests).toHaveLength(0);

    const again = await exchange(landing(await standInSignIn(providerName, { email })).code);
    expect(again.body).toMatchObject({ isNewUser: false, user: { id: exchanged.body.user.id } });
  });

  it('can play an unverified address, which is refused like a real one', async () => {
    enable();
    const email = uniqueEmail('standin-unverified');
    expect(landing(await standInSignIn('google', { email, verified: false }))).toEqual({ error: 'email_not_verified' });
    expect(await userByEmail(email)).toHaveLength(0);
  });

  it('its tokens are worthless to the real flow', async () => {
    enable();
    const { issueStandInIdToken } = await import('../../services/oauth/standin.js');
    delete process.env.OAUTH_STANDIN;

    const attempt = await start('google');
    expect(attempt.location.hostname).toBe('accounts.google.com');
    const email = uniqueEmail('standin-token');
    provider.tokenResponse = () => jsonResponse(200, { id_token: issueStandInIdToken({ provider: 'google', email, nonce: attempt.params.nonce }) });
    const res = await request(app).get('/api/oauth/web/google/callback').set('Cookie', attempt.cookie).query({ code: 'c', state: attempt.params.state });
    expect(landing(res)).toEqual({ error: 'invalid_token' });

    const mobile = await request(app).post('/api/oauth/google/mobile').send({ idToken: issueStandInIdToken({ provider: 'google', email }) });
    expect(mobile.status).toBe(401);
    expect(await userByEmail(email)).toHaveLength(0);
  });

  describe('refuses to run anywhere but a local development machine', () => {
    const probe = async (headers = {}) => {
      const providers = await request(app).get('/api/auth/providers').set(headers);
      const page = await request(app).get('/api/oauth/web/standin/authorize').set(headers).query({ provider: 'google', state: 's', nonce: 'n' });
      const submit = await request(app).post('/api/oauth/web/standin/authorize').set(headers).type('form')
        .send({ provider: 'google', state: 's', nonce: 'n', email: 'x@example.test', email_verified: 'true' });
      const begin = await request(app).get('/api/oauth/web/google/start').set(headers);
      return { providers: providers.body, page: page.status, submit: submit.status, begin: begin.headers.location };
    };

    it('in production', async () => {
      enable();
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const outcome = await probe();
        expect(outcome.providers.standIn).toBe(false);
        expect([outcome.page, outcome.submit]).toEqual([404, 404]);
        expect(outcome.begin).toContain('https://accounts.google.com/');
      } finally {
        process.env.NODE_ENV = previous;
      }
    });

    it('in production without real providers configured: no sign-in at all rather than the stand-in', async () => {
      enable();
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      delete process.env.GOOGLE_WEB_CLIENT_ID;
      delete process.env.APPLE_WEB_CLIENT_ID;
      try {
        const outcome = await probe();
        expect(outcome.providers).toEqual({ google: false, apple: false, standIn: false });
        expect(outcome.begin).toBe(`${CALLBACK}#error=provider_not_configured`);
      } finally {
        process.env.NODE_ENV = previous;
      }
    });

    it('when the web app is not on localhost', async () => {
      enable();
      process.env.WEB_APP_URL = 'https://app.example.test';
      const outcome = await probe();
      expect(outcome.providers.standIn).toBe(false);
      expect([outcome.page, outcome.submit]).toEqual([404, 404]);
      expect(outcome.begin).toContain('https://accounts.google.com/');
    });

    it.each([
      ['through a proxy', { 'X-Forwarded-For': '203.0.113.9' }],
      ['with a forwarded host', { 'X-Forwarded-Host': 'api.example.test' }],
      ['addressed to a public host name', { Host: 'api.example.test' }],
    ])('for a request %s', async (label, headers) => {
      enable();
      const outcome = await probe(headers);
      expect(outcome.providers.standIn).toBe(false);
      expect([outcome.page, outcome.submit]).toEqual([404, 404]);
      expect(outcome.begin).toContain('https://accounts.google.com/');
    });

    it('a callback for a stand-in attempt is refused once the stand-in is no longer allowed', async () => {
      enable();
      const attempt = await start('google');
      const submitted = await request(app).post('/api/oauth/web/standin/authorize').type('form').send({
        provider: 'google', state: attempt.params.state, nonce: attempt.params.nonce, code_challenge: attempt.params.code_challenge,
        email: uniqueEmail('late-standin'), email_verified: 'true',
      });
      const back = new URL(submitted.headers.location, 'http://127.0.0.1');

      const res = await request(app).get(`${back.pathname}${back.search}`).set('Cookie', attempt.cookie).set('X-Forwarded-For', '203.0.113.9');
      expect(landing(res)).toEqual({ error: 'provider_not_configured' });
    });
  });
});
