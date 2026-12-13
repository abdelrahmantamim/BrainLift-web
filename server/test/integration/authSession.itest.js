/**
 * Email/password accounts and sessions against a real PostgreSQL database:
 * sign-up, the role lock, sign-in, sign-out, session renewal, changing and
 * resetting passwords, and every password hash format still in the database.
 *
 * The app under test is the real routers behind the real global middleware
 * (see createAuthTestApp). Outgoing email is captured, never sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = 'integration-test-secret-not-used-anywhere-else';
  process.env.WEB_APP_URL = 'http://localhost:5173';
  return { resets: [] };
});

vi.mock('../../services/email.service.js', () => ({
  sendPasswordResetEmail: vi.fn(async (to, url) => { mail.resets.push({ to, url }); }),
  sendWelcomeEmail: vi.fn(async () => {}),
}));

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { resetAllLimiters } from '../../middleware/rateLimiter.middleware.js';
import { sanitizeText } from '../../middleware/xssProtection.middleware.js';
import { identifyHashFormat } from '../../utils/passwordHash.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createAuthTestApp, createTestSession, createTestUser, SESSION_COOKIE } from '../helpers/auth.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let db;
let app;

const uniqueEmail = (label = 'student') => `${label}-${crypto.randomBytes(5).toString('hex')}@example.test`;

const signUp = (body) => request(app).post('/api/auth/sign-up/email').send(body);
const signIn = (email, password) => request(app).post('/api/auth/sign-in/email').send({ email, password });
const whoami = (token) => request(app).get('/api/protected/whoami').set(authHeader(token));

async function storedHash(userId) {
  const { rows } = await db.pool.query(
    `SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [userId],
  );
  return rows[0]?.password ?? null;
}

async function setStoredHash(userId, hash) {
  await db.pool.query(
    `UPDATE account SET password = $1 WHERE "userId" = $2 AND "providerId" = 'credential'`, [hash, userId],
  );
}

async function sessionCount(userId) {
  const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM session WHERE "userId" = $1', [userId]);
  return rows[0].n;
}

// The hash the former hand-rolled change-password endpoint wrote.
function legacyS2Hash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `s2:${salt}:${key.toString('hex')}`;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  app = await createAuthTestApp();
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

beforeEach(async () => {
  await resetAllLimiters();
  mail.resets.length = 0;
});

describe('sign-up', () => {
  it('creates the user, its profile and a session under one UUID', async () => {
    const email = uniqueEmail();
    const res = await signUp({ email, password: 'correct horse 42', name: 'Ada Example', studentType: 'college' });

    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user.id).toMatch(UUID);
    expect(res.body.user).toMatchObject({ email, name: 'Ada Example', role: 'user', student_type: 'college' });
    expect(res.headers['set-cookie'].join(';')).toContain(`${SESSION_COOKIE}=`);

    const { rows: users } = await db.pool.query('SELECT id, uid, role, "emailVerified" FROM "user" WHERE email = $1', [email]);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: res.body.user.id, uid: res.body.user.id, role: 'user', emailVerified: false });

    const { rows: profiles } = await db.pool.query('SELECT id, email, student_type FROM profiles WHERE id = $1', [users[0].id]);
    expect(profiles).toEqual([{ id: users[0].id, email, student_type: 'college' }]);

    expect(identifyHashFormat(await storedHash(users[0].id))).toBe('native');
    expect((await whoami(res.body.token)).body).toMatchObject({ userId: users[0].id, role: 'user' });
  });

  it.each([
    ['role', 'admin'],
    ['isAdmin', true],
    ['emailVerified', true],
    ['id', '00000000-0000-4000-8000-000000000000'],
    ['metadata', { role: 'admin' }],
  ])('refuses a sign-up that tries to set %s and creates nothing', async (field, value) => {
    const email = uniqueEmail('escalate');
    const res = await signUp({ email, password: 'correct horse 42', name: 'Mallory', [field]: value });

    expect(res.status).toBe(400);
    expect(typeof res.body.error.message).toBe('string');
    const { rows } = await db.pool.query('SELECT 1 FROM "user" WHERE email = $1', [email]);
    expect(rows).toHaveLength(0);
  });

  it('refuses a second account for the same address in another letter case', async () => {
    const email = uniqueEmail('case');
    expect((await signUp({ email, password: 'correct horse 42', name: 'First' })).status).toBe(200);

    const res = await signUp({ email: email.toUpperCase(), password: 'another pass 43', name: 'Second' });
    expect(res.status).toBe(400);
    const { rows } = await db.pool.query('SELECT 1 FROM "user" WHERE lower(email) = $1', [email]);
    expect(rows).toHaveLength(1);
  });
});

describe('the role cannot be changed through any request', () => {
  it('PATCH /api/auth/update-user refuses role and leaves it unchanged', async () => {
    const user = await createTestUser(db.pool);
    for (const body of [{ role: 'admin' }, { name: 'New Name', role: 'admin' }, { emailVerified: true }, { metadata: { admin: true } }]) {
      const res = await request(app).patch('/api/auth/update-user').set(authHeader(user.token)).send(body);
      expect(res.status).toBe(400);
    }
    const { rows } = await db.pool.query('SELECT role, name, "emailVerified" FROM "user" WHERE id = $1', [user.id]);
    expect(rows[0]).toEqual({ role: 'user', name: 'Test User', emailVerified: false });
  });

  it('PATCH /api/auth/update-user still changes the display name', async () => {
    const user = await createTestUser(db.pool);
    const res = await request(app).patch('/api/auth/update-user').set(authHeader(user.token)).send({ name: 'Renamed Person' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ name: 'Renamed Person', role: 'user' });
  });

  it('PATCH /api/profile/me cannot touch the role either', async () => {
    const user = await createTestUser(db.pool);
    const res = await request(app).patch('/api/profile/me').set(authHeader(user.token)).send({ username: 'Nick', role: 'admin' });
    expect(res.status).toBe(200);
    const { rows } = await db.pool.query('SELECT role FROM "user" WHERE id = $1', [user.id]);
    expect(rows[0].role).toBe('user');
  });

  it('a role granted in the database applies to the very next request, and so does its removal', async () => {
    const user = await createTestUser(db.pool);
    expect((await whoami(user.token)).body.role).toBe('user');
    await db.pool.query(`UPDATE "user" SET role = 'admin' WHERE id = $1`, [user.id]);
    expect((await whoami(user.token)).body.role).toBe('admin');
    await db.pool.query(`UPDATE "user" SET role = 'user' WHERE id = $1`, [user.id]);
    expect((await whoami(user.token)).body.role).toBe('user');
  });
});

describe('sign-in and reading the session', () => {
  it('signs in with the right password, in any letter case of the address', async () => {
    const user = await createTestUser(db.pool, { password: 'correct horse 42', platform: 'mobile' });

    const res = await signIn(user.email.toUpperCase(), 'correct horse 42');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ redirect: false, user: { id: user.id, email: user.email, role: 'user' } });
    expect(res.body.token).toEqual(expect.any(String));

    const session = await request(app).get('/api/auth/get-session').set(authHeader(res.body.token));
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({ token: res.body.token, user: { id: user.id }, session: { userId: user.id } });

    const viaCookie = await request(app).get('/api/auth/get-session').set('Cookie', `${SESSION_COOKIE}=${res.body.token}`);
    expect(viaCookie.body.user.id).toBe(user.id);
  });

  it('answers a wrong password and an unknown address identically', async () => {
    const user = await createTestUser(db.pool, { password: 'correct horse 42' });
    const wrong = await signIn(user.email, 'not the password');
    const unknown = await signIn(uniqueEmail('nobody'), 'not the password');

    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: { message: 'Invalid email or password', code: 'INVALID_CREDENTIALS' } });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });

  it('get-session answers 200 null for no token and for an unknown token', async () => {
    const none = await request(app).get('/api/auth/get-session');
    expect(none.status).toBe(200);
    expect(none.body).toBeNull();

    const unknown = await request(app).get('/api/auth/get-session').set(authHeader('no-such-token'));
    expect(unknown.status).toBe(200);
    expect(unknown.body).toBeNull();
  });

  it('a valid bearer token wins over a stale cookie', async () => {
    const user = await createTestUser(db.pool);
    const res = await whoami(user.token).set('Cookie', `${SESSION_COOKIE}=stale-or-forged`);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(user.id);
  });

  it('creates the profile row for an account that has none', async () => {
    const user = await createTestUser(db.pool);
    await db.pool.query('DELETE FROM profiles WHERE id = $1', [user.id]);

    expect((await whoami(user.token)).status).toBe(200);
    const { rows } = await db.pool.query('SELECT id::text, email FROM profiles WHERE id = $1', [user.id]);
    expect(rows).toEqual([{ id: user.id, email: user.email }]);
  });
});

describe('sign-out ends the session everywhere', () => {
  it('deletes the session row; the token then fails every check and cannot be revived', async () => {
    const user = await createTestUser(db.pool, { password: 'correct horse 42' });
    const { token } = (await signIn(user.email, 'correct horse 42')).body;
    expect((await whoami(token)).status).toBe(200);

    const out = await request(app).post('/api/auth/sign-out').set(authHeader(token));
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true });

    const { rows } = await db.pool.query('SELECT 1 FROM session WHERE token = $1', [token]);
    expect(rows).toHaveLength(0);

    const denied = await whoami(token);
    expect(denied.status).toBe(401);
    expect(denied.body.error.code).toBe('INVALID_SESSION');
    expect((await request(app).get('/api/auth/get-session').set(authHeader(token))).body).toBeNull();
    expect((await request(app).get('/api/auth/me').set(authHeader(token))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh-token').set(authHeader(token))).status).toBe(401);
    expect((await request(app).post('/api/auth/session/extend-session').set(authHeader(token))).status).toBe(401);
    expect((await request(app).get('/api/auth/session/session-info').set(authHeader(token))).body.isValid).toBe(false);

    // The user's other device is unaffected.
    expect((await whoami(user.token)).status).toBe(200);
  });

  it('ends a cookie session and clears the cookie', async () => {
    const user = await createTestUser(db.pool);
    const out = await request(app).post('/api/auth/sign-out').set('Cookie', user.cookie);
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie'].join(';')).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    expect((await request(app).get('/api/protected/whoami').set('Cookie', user.cookie)).status).toBe(401);
  });

  it('ends both sessions when the header and the cookie are two sessions of the same person', async () => {
    const user = await createTestUser(db.pool);
    const second = await createTestSession(db.pool, user.id);
    const out = await request(app).post('/api/auth/sign-out').set(authHeader(user.token)).set('Cookie', second.cookie);
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie'].join(';')).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    expect(await sessionCount(user.id)).toBe(0);
  });

  it('a late sign-out for the previous person leaves the next person on a shared computer signed in', async () => {
    const previous = await createTestUser(db.pool);
    const current = await createTestUser(db.pool);

    const out = await request(app).post('/api/auth/sign-out').set(authHeader(previous.token)).set('Cookie', current.cookie);
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie']).toBeUndefined();
    expect((await whoami(previous.token)).status).toBe(401);
    expect((await request(app).get('/api/protected/whoami').set('Cookie', current.cookie)).status).toBe(200);
  });

  it('is harmless without a session', async () => {
    const out = await request(app).post('/api/auth/sign-out');
    expect(out.status).toBe(200);
  });
});

describe('session renewal has one implementation behind both paths', () => {
  it.each([
    ['/api/auth/refresh-token'],
    ['/api/auth/session/extend-session'],
  ])('POST %s keeps the token and pushes its expiry out', async (path) => {
    const user = await createTestUser(db.pool);
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    await db.pool.query('UPDATE session SET "expiresAt" = $1 WHERE token = $2', [soon, user.token]);

    const res = await request(app).post(path).set(authHeader(user.token));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: user.token, sessionToken: user.token, user: { id: user.id } });
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);

    const { rows } = await db.pool.query('SELECT "expiresAt" FROM session WHERE token = $1', [user.token]);
    expect(rows[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect((await whoami(user.token)).status).toBe(200);
  });

  it('renews a session that expired an hour ago, which ordinary requests reject', async () => {
    const user = await createTestUser(db.pool);
    const lapsed = await createTestSession(db.pool, user.id, { expiresAt: new Date(Date.now() - 60 * 60 * 1000) });
    expect((await whoami(lapsed.token)).status).toBe(401);

    const res = await request(app).post('/api/auth/refresh-token').set(authHeader(lapsed.token));
    expect(res.status).toBe(200);
    expect(res.body.token).toBe(lapsed.token);
    expect((await whoami(lapsed.token)).status).toBe(200);
  });

  it('does not renew a session that expired days ago, or a token that never existed', async () => {
    const user = await createTestUser(db.pool);
    const old = await createTestSession(db.pool, user.id, { expiresAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });

    for (const token of [old.token, 'never-issued']) {
      const res = await request(app).post('/api/auth/session/extend-session').set(authHeader(token));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SESSION');
    }
    expect((await request(app).post('/api/auth/refresh-token')).status).toBe(401);
  });
});

describe('changing the password', () => {
  it.each([
    ['/api/auth/change-password'],
    ['/api/profile/change-password'],
  ])('POST %s: change, sign out, sign in with the new password; the old one no longer works', async (path) => {
    const user = await createTestUser(db.pool, { password: 'first password 1' });
    const { token } = (await signIn(user.email, 'first password 1')).body;
    const otherDevice = await createTestSession(db.pool, user.id, { platform: 'mobile' });

    const changed = await request(app).post(path).set(authHeader(token))
      .send({ currentPassword: 'first password 1', newPassword: 'second password 2' });
    expect(changed.status).toBe(200);
    expect(changed.body.success).toBe(true);

    // This device stays signed in; every other session of the account is gone.
    expect((await whoami(token)).status).toBe(200);
    expect((await whoami(otherDevice.token)).status).toBe(401);
    expect((await whoami(user.token)).status).toBe(401);

    expect((await request(app).post('/api/auth/sign-out').set(authHeader(token))).status).toBe(200);
    expect((await whoami(token)).status).toBe(401);

    const withOld = await signIn(user.email, 'first password 1');
    expect(withOld.status).toBe(400);
    expect(withOld.body.error.code).toBe('INVALID_CREDENTIALS');

    const withNew = await signIn(user.email, 'second password 2');
    expect(withNew.status).toBe(200);
    expect((await whoami(withNew.body.token)).body.userId).toBe(user.id);

    expect(identifyHashFormat(await storedHash(user.id))).toBe('native');
    const { rows } = await db.pool.query(
      `SELECT details FROM security_events WHERE user_id = $1 AND event_type = 'password_changed'`, [user.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].details.sessionsRevoked).toBe(2);
  });

  it('refuses a wrong current password, a weak new one and an unchanged one, and changes nothing', async () => {
    const user = await createTestUser(db.pool, { password: 'first password 1' });
    const before = await storedHash(user.id);
    const attempt = (body) => request(app).post('/api/auth/change-password').set(authHeader(user.token)).send(body);

    const wrong = await attempt({ currentPassword: 'guess', newPassword: 'second password 2' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_PASSWORD');

    const weak = await attempt({ currentPassword: 'first password 1', newPassword: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');

    const same = await attempt({ currentPassword: 'first password 1', newPassword: 'first password 1' });
    expect(same.status).toBe(400);
    expect(same.body.error.code).toBe('SAME_PASSWORD');

    expect(await storedHash(user.id)).toBe(before);
    expect((await request(app).post('/api/auth/change-password').send({ currentPassword: 'a', newPassword: 'b' })).status).toBe(401);
  });

  it('tells an account without a password how to get one', async () => {
    const user = await createTestUser(db.pool);
    const res = await request(app).post('/api/auth/change-password').set(authHeader(user.token))
      .send({ currentPassword: 'anything', newPassword: 'second password 2' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('NO_PASSWORD');
  });
});

describe('every password hash format in the database still signs in', () => {
  const password = 'Legacy pass 77';
  const formats = [
    ['the former change-password format (s2:)', 'legacy-s2', () => legacyS2Hash(password)],
    ['bcrypt (migrated administrators)', 'bcrypt', () => bcrypt.hashSync(password, 4)],
  ];

  it.each(formats)('%s: sign-in succeeds and the hash is replaced by a native one', async (label, format, makeHash) => {
    const user = await createTestUser(db.pool, { password: 'placeholder 00' });
    await setStoredHash(user.id, makeHash());
    expect(identifyHashFormat(await storedHash(user.id))).toBe(format);

    expect((await signIn(user.email, 'wrong password')).status).toBe(400);
    expect(identifyHashFormat(await storedHash(user.id))).toBe(format);

    const res = await signIn(user.email, password);
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
    expect(identifyHashFormat(await storedHash(user.id))).toBe('native');

    // …and the upgraded hash is of the same password.
    expect((await signIn(user.email, password)).status).toBe(200);
    expect((await signIn(user.email, 'wrong password')).status).toBe(400);
  });

  it.each(formats)('%s: the password can be changed', async (label, format, makeHash) => {
    const user = await createTestUser(db.pool, { password: 'placeholder 00' });
    await setStoredHash(user.id, makeHash());

    const changed = await request(app).post('/api/auth/change-password').set(authHeader(user.token))
      .send({ currentPassword: password, newPassword: 'brand new pass 9' });
    expect(changed.status).toBe(200);
    expect(identifyHashFormat(await storedHash(user.id))).toBe('native');
    expect((await signIn(user.email, 'brand new pass 9')).status).toBe(200);
    expect((await signIn(user.email, password)).status).toBe(400);
  });

  it.each(formats)('%s: a password reset works', async (label, format, makeHash) => {
    const user = await createTestUser(db.pool, { password: 'placeholder 00' });
    await setStoredHash(user.id, makeHash());

    expect((await request(app).post('/api/auth/forget-password').send({ email: user.email })).status).toBe(200);
    const token = new URL(mail.resets.at(-1).url).searchParams.get('token');
    const reset = await request(app).post('/api/auth/reset-password').send({ token, newPassword: 'after reset 55' });
    expect(reset.status).toBe(200);
    expect(identifyHashFormat(await storedHash(user.id))).toBe('native');
    expect((await signIn(user.email, 'after reset 55')).status).toBe(200);
    expect((await signIn(user.email, password)).status).toBe(400);
  });

  it('a password that the old input filter rewrote before hashing still signs in, exactly as typed', async () => {
    // "<" and what follows used to be stripped from every request field, so
    // the stored hash is of the filtered text.
    const typed = 'tr1cky<b>pass</b>word<3';
    const filtered = sanitizeText(typed);
    expect(filtered).not.toBe(typed);

    const user = await createTestUser(db.pool, { password: filtered });
    expect((await signIn(user.email, 'tr1cky')).status).toBe(400);

    const res = await signIn(user.email, typed);
    expect(res.status).toBe(200);

    // Re-hashed from the password as typed: it keeps working, and its filtered form stops.
    expect((await signIn(user.email, typed)).status).toBe(200);
    expect((await signIn(user.email, filtered)).status).toBe(400);
  });

  it('a new password containing "<" is stored and checked exactly as typed', async () => {
    const email = uniqueEmail('angle');
    const typed = 'a<b and c>d 123';
    expect((await signUp({ email, password: typed, name: 'Angle' })).status).toBe(200);
    expect((await signIn(email, typed)).status).toBe(200);
    expect((await signIn(email, sanitizeText(typed))).status).toBe(400);
  });
});

describe('password reset', () => {
  it('sends a link to the web app, sets the new password and ends every session', async () => {
    const user = await createTestUser(db.pool, { password: 'first password 1' });
    const otherDevice = await createTestSession(db.pool, user.id);

    const asked = await request(app).post('/api/auth/forget-password')
      .send({ email: user.email, redirectTo: 'https://evil.example/steal' });
    expect(asked.status).toBe(200);
    expect(mail.resets).toHaveLength(1);
    expect(mail.resets[0].to).toBe(user.email);
    const link = new URL(mail.resets[0].url);
    expect(`${link.origin}${link.pathname}`).toBe('http://localhost:5173/auth/reset-password');
    const token = link.searchParams.get('token');
    expect(token).toEqual(expect.any(String));

    const weak = await request(app).post('/api/auth/reset-password').send({ token, newPassword: 'short' });
    expect(weak.status).toBe(400);

    const reset = await request(app).post('/api/auth/reset-password').send({ token, newPassword: 'after reset 55' });
    expect(reset.status).toBe(200);

    expect(await sessionCount(user.id)).toBe(0);
    expect((await whoami(user.token)).status).toBe(401);
    expect((await whoami(otherDevice.token)).status).toBe(401);
    expect((await signIn(user.email, 'first password 1')).status).toBe(400);
    expect((await signIn(user.email, 'after reset 55')).status).toBe(200);

    // The link works once.
    const again = await request(app).post('/api/auth/reset-password').send({ token, newPassword: 'third password 3' });
    expect(again.status).toBe(400);
    expect((await signIn(user.email, 'after reset 55')).status).toBe(200);
  });

  it('answers the same for an unknown address and sends nothing', async () => {
    const res = await request(app).post('/api/auth/forget-password').send({ email: uniqueEmail('nobody') });
    expect(res.status).toBe(200);
    expect(mail.resets).toHaveLength(0);
  });

  it('gives an account without a password one (how an account recovers after its password was removed)', async () => {
    const user = await createTestUser(db.pool);
    expect(await storedHash(user.id)).toBeNull();

    await request(app).post('/api/auth/forget-password').send({ email: user.email });
    const token = new URL(mail.resets.at(-1).url).searchParams.get('token');
    expect((await request(app).post('/api/auth/reset-password').send({ token, newPassword: 'after reset 55' })).status).toBe(200);
    expect((await signIn(user.email, 'after reset 55')).status).toBe(200);
  });

  it('refuses an invalid token', async () => {
    const res = await request(app).post('/api/auth/reset-password').send({ token: 'not-a-token', newPassword: 'after reset 55' });
    expect(res.status).toBe(400);
    expect(typeof res.body.error.message).toBe('string');
  });
});

describe('GET /api/auth/providers', () => {
  it('reports which sign-in buttons to show', async () => {
    const res = await request(app).get('/api/auth/providers');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ google: false, apple: false, standIn: false });
  });
});
