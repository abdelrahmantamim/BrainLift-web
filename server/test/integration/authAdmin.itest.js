/**
 * Administrator access against a real PostgreSQL database.
 *
 * An administrator is an account whose `"user".role` is 'admin', read from the
 * database on every request. These tests drive the dashboard's sign-in
 * contract and check that nothing under /api/admin — and no feature-flag
 * write — is reachable by anyone else.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = 'integration-test-secret-not-used-anywhere-else';
});

import bcrypt from 'bcryptjs';
import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { resetAllLimiters } from '../../middleware/rateLimiter.middleware.js';
import { identifyHashFormat } from '../../utils/passwordHash.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createAuthTestApp, createTestUser } from '../helpers/auth.js';

let db;
let app;

const login = (email, password) => request(app).post('/api/admin/auth/login').send({ email, password });
const check = (token) => request(app).get('/api/admin/auth/check').set(authHeader(token));

// One GET per admin router, including the three that used to be mounted separately.
const ADMIN_ROUTES = [
  ['get', '/api/admin/health'],
  ['get', '/api/admin/rate-limits'],
  ['get', '/api/admin/users'],
  ['get', '/api/admin/stats/dashboard'],
  ['get', '/api/admin/moderation/queue'],
  ['get', '/api/admin/viral/status'],
  ['get', '/api/admin/circuit-breaker/status'],
  ['post', '/api/admin/circuit-breaker/reset-all'],
  ['put', '/api/admin/viral/thresholds'],
  ['post', '/api/admin/rate-limits/reset-all'],
  ['get', '/api/admin/no-such-router/anything'],
];

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  app = await createAuthTestApp({ admin: true });
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

beforeEach(async () => {
  await resetAllLimiters();
});

describe('dashboard sign-in', () => {
  it('signs an administrator in with a real session token', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'admin password 1', name: 'Site Admin' });

    const res = await login(admin.email, 'admin password 1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      token: expect.any(String),
      user: { id: admin.id, email: admin.email, name: 'Site Admin', role: 'admin' },
    });

    // The token is a row of the session table, valid wherever sessions are.
    const { rows } = await db.pool.query('SELECT "userId" FROM session WHERE token = $1', [res.body.token]);
    expect(rows).toEqual([{ userId: admin.id }]);
    expect((await request(app).get('/api/protected/whoami').set(authHeader(res.body.token))).body.role).toBe('admin');

    const checked = await check(res.body.token);
    expect(checked.status).toBe(200);
    expect(checked.body).toEqual({ success: true, user: { id: admin.id, email: admin.email, name: 'Site Admin', role: 'admin' } });
  });

  it('refuses an ordinary account with the right password, a wrong password and an unknown address alike', async () => {
    const user = await createTestUser(db.pool, { password: 'user password 1' });
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'admin password 1' });

    for (const res of [
      await login(user.email, 'user password 1'),
      await login(admin.email, 'not the password'),
      await login('nobody@example.test', 'whatever password'),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { message: 'Invalid credentials', code: 'INVALID_CREDENTIALS' } });
    }
  });

  it('accepts an administrator migrated with a bcrypt hash and upgrades the hash', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'placeholder 00' });
    await db.pool.query(
      `UPDATE account SET password = $1 WHERE "userId" = $2 AND "providerId" = 'credential'`,
      [bcrypt.hashSync('old admin pass 5', 4), admin.id],
    );

    expect((await login(admin.email, 'old admin pass 5')).status).toBe(200);
    const { rows } = await db.pool.query(`SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [admin.id]);
    expect(identifyHashFormat(rows[0].password)).toBe('native');
    expect((await login(admin.email, 'old admin pass 5')).status).toBe(200);
  });

  it('refresh keeps a live or just-expired session going and returns the same shape as login', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'admin password 1' });
    const { token } = (await login(admin.email, 'admin password 1')).body;

    await db.pool.query(`UPDATE session SET "expiresAt" = NOW() - INTERVAL '10 minutes' WHERE token = $1`, [token]);
    expect((await check(token)).status).toBe(401);

    const res = await request(app).post('/api/admin/auth/refresh').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, token, user: { id: admin.id, role: 'admin' } });
    expect((await check(token)).status).toBe(200);
  });

  it('logout deletes the session; the token then fails check and refresh', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'admin password 1' });
    const { token } = (await login(admin.email, 'admin password 1')).body;

    const out = await request(app).post('/api/admin/auth/logout').set(authHeader(token));
    expect(out.status).toBe(200);
    expect(out.body.success).toBe(true);

    const { rows } = await db.pool.query('SELECT 1 FROM session WHERE token = $1', [token]);
    expect(rows).toHaveLength(0);
    expect((await check(token)).status).toBe(401);
    const refresh = await request(app).post('/api/admin/auth/refresh').set(authHeader(token));
    expect(refresh.status).toBe(403);
    expect(refresh.body.error.code).toBe('ADMIN_SESSION_ENDED');
    expect((await request(app).get('/api/admin/health').set(authHeader(token))).status).toBe(401);
  });

  it('refresh refuses an ordinary user and a request without a token', async () => {
    const user = await createTestUser(db.pool);
    expect((await request(app).post('/api/admin/auth/refresh').set(authHeader(user.token))).status).toBe(403);
    expect((await request(app).post('/api/admin/auth/refresh')).status).toBe(403);
  });
});

describe('the role is checked in the database on every request', () => {
  it('removing the role locks an administrator out at once, token and all', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin', password: 'admin password 1' });
    const { token } = (await login(admin.email, 'admin password 1')).body;
    expect((await request(app).get('/api/admin/health').set(authHeader(token))).status).toBe(200);

    await db.pool.query(`UPDATE "user" SET role = 'user' WHERE id = $1`, [admin.id]);

    const health = await request(app).get('/api/admin/health').set(authHeader(token));
    expect(health.status).toBe(403);
    expect(health.body.error.code).toBe('ADMIN_REQUIRED');
    expect((await check(token)).status).toBe(403);
    expect((await request(app).post('/api/admin/auth/refresh').set(authHeader(token))).status).toBe(403);
    expect((await login(admin.email, 'admin password 1')).status).toBe(401);
  });

  it('granting the role in the database is all it takes', async () => {
    const user = await createTestUser(db.pool);
    expect((await request(app).get('/api/admin/health').set(authHeader(user.token))).status).toBe(403);
    await db.pool.query(`UPDATE "user" SET role = 'admin' WHERE id = $1`, [user.id]);
    const res = await request(app).get('/api/admin/health').set(authHeader(user.token));
    expect(res.status).toBe(200);
    expect(res.body.admin).toEqual({ id: user.id, email: user.email, role: 'admin' });
  });
});

describe('everything under /api/admin requires an administrator', () => {
  it.each(ADMIN_ROUTES)('%s %s → 401 without a session, 403 for an ordinary user', async (method, path) => {
    const anonymous = await request(app)[method](path);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('AUTH_REQUIRED');

    const user = await createTestUser(db.pool);
    const forbidden = await request(app)[method](path).set(authHeader(user.token));
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('ADMIN_REQUIRED');

    // A cookie session is treated no differently.
    expect((await request(app)[method](path).set('Cookie', user.cookie)).status).toBe(403);
  });

  it('lets an administrator through to each router', async () => {
    const admin = await createTestUser(db.pool, { role: 'admin' });
    for (const path of ['/api/admin/health', '/api/admin/rate-limits', '/api/admin/viral/status', '/api/admin/circuit-breaker/status']) {
      const res = await request(app).get(path).set(authHeader(admin.token));
      expect([res.status, path]).toEqual([200, path]);
    }
  });
});

describe('feature flags', () => {
  it('anyone may read them', async () => {
    const res = await request(app).get('/api/feature-flags');
    expect(res.status).toBe(200);
    expect(res.body.flags.map((flag) => flag.id)).toContain('web-login-enabled');
  });

  it('only an administrator may change, create or delete one', async () => {
    const user = await createTestUser(db.pool);
    const admin = await createTestUser(db.pool, { role: 'admin' });
    const writes = [
      () => request(app).put('/api/feature-flags/web-login-enabled').send({ enabled: false }),
      () => request(app).post('/api/feature-flags').send({ id: 'injected', name: 'Injected', enabled: true }),
      () => request(app).delete('/api/feature-flags/web-login-enabled'),
    ];

    for (const write of writes) {
      expect((await write()).status).toBe(401);
      expect((await write().set(authHeader(user.token))).status).toBe(403);
    }
    const after = await request(app).get('/api/feature-flags');
    expect(after.body.flags).toEqual([expect.objectContaining({ id: 'web-login-enabled', enabled: true })]);

    const changed = await request(app).put('/api/feature-flags/web-login-enabled').set(authHeader(admin.token)).send({ enabled: false });
    expect(changed.status).toBe(200);
    expect((await request(app).get('/api/feature-flags/web-login-enabled')).body.flag.enabled).toBe(false);
    // Leave the flag as it was for anything else running in this process.
    await request(app).put('/api/feature-flags/web-login-enabled').set(authHeader(admin.token)).send({ enabled: true });
  });
});
