/**
 * A database outage must never look like "you are signed out".
 *
 * This file runs its own PostgreSQL server so that it can stop it and start
 * it again. While it is down every session-dependent endpoint answers a
 * retryable 503 — never 401, never a null session, never a cleared cookie —
 * and once it is back the very same token works again.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = 'integration-test-secret-not-used-anywhere-else';
});

vi.mock('../../services/email.service.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => {}),
  sendWelcomeEmail: vi.fn(async () => {}),
}));

import request from 'supertest';
import { closePool, configureDatabase, getPool } from '../../db/index.js';
import { migrate } from '../../db/migrate.js';
import { resetAllLimiters } from '../../middleware/rateLimiter.middleware.js';
import { startRestartablePostgres } from '../helpers/pg.js';
import { authHeader, createAuthTestApp, createTestUser, SESSION_COOKIE } from '../helpers/auth.js';

const UNAVAILABLE = {
  error: {
    message: 'The service is temporarily unavailable. Please try again.',
    code: 'SERVICE_UNAVAILABLE',
    retryable: true,
  },
};

let server;
let app;
let user;
let admin;

function expectUnavailable(res) {
  expect(res.status).toBe(503);
  expect(res.body).toEqual(UNAVAILABLE);
  expect(res.headers['retry-after']).toBe('5');
  // Nothing may tell the browser to drop its session.
  expect(res.headers['set-cookie']).toBeUndefined();
}

beforeAll(async () => {
  server = await startRestartablePostgres();
  await migrate({ connectionString: server.url });
  await configureDatabase({ connectionString: server.url });
  app = await createAuthTestApp({ admin: true });
  user = await createTestUser(getPool(), { password: 'correct horse 42' });
  admin = await createTestUser(getPool(), { role: 'admin', password: 'admin password 1' });
});

afterAll(async () => {
  await closePool();
  await server?.destroy();
});

describe('while the database is unreachable, then after it returns', () => {
  it('works before the outage', async () => {
    const res = await request(app).get('/api/protected/whoami').set(authHeader(user.token));
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(user.id);
  });

  it('answers 503 + Retry-After on every session-dependent endpoint during the outage', async () => {
    await server.stop();
    await resetAllLimiters();

    const bearer = authHeader(user.token);
    expectUnavailable(await request(app).get('/api/protected/whoami').set(bearer));
    expectUnavailable(await request(app).get('/api/protected/whoami').set('Cookie', user.cookie));
    expectUnavailable(await request(app).get('/api/auth/me').set(bearer));
    expectUnavailable(await request(app).get('/api/profile/me').set(bearer));

    // "Is this token still signed in?" must not answer null.
    expectUnavailable(await request(app).get('/api/auth/get-session').set(bearer));
    expectUnavailable(await request(app).get('/api/auth/get-session').set('Cookie', user.cookie));
    expectUnavailable(await request(app).get('/api/auth/session/session-info').set(bearer));

    expectUnavailable(await request(app).post('/api/auth/refresh-token').set(bearer));
    expectUnavailable(await request(app).post('/api/auth/session/extend-session').set(bearer));

    // Sign-out could not delete the session, so it must not claim it did.
    expectUnavailable(await request(app).post('/api/auth/sign-out').set('Cookie', user.cookie));

    expectUnavailable(await request(app).post('/api/auth/sign-in/email').send({ email: user.email, password: 'correct horse 42' }));
    expectUnavailable(await request(app).post('/api/auth/sign-in/email').send({ email: user.email, password: 'wrong password' }));
    expectUnavailable(await request(app).post('/api/auth/sign-up/email').send({ email: 'during-outage@example.test', password: 'correct horse 42', name: 'Late' }));
    expectUnavailable(await request(app).post('/api/auth/forget-password').send({ email: user.email }));
    expectUnavailable(await request(app).post('/api/auth/change-password').set(bearer).send({ currentPassword: 'correct horse 42', newPassword: 'another pass 43' }));
    expectUnavailable(await request(app).patch('/api/auth/update-user').set(bearer).send({ name: 'Renamed' }));

    expectUnavailable(await request(app).get('/api/admin/auth/check').set(authHeader(admin.token)));
    expectUnavailable(await request(app).get('/api/admin/health').set(authHeader(admin.token)));
    expectUnavailable(await request(app).post('/api/admin/auth/refresh').set(authHeader(admin.token)));
    expectUnavailable(await request(app).post('/api/admin/auth/login').send({ email: admin.email, password: 'admin password 1' }));
    expectUnavailable(await request(app).put('/api/feature-flags/web-login-enabled').set(authHeader(admin.token)).send({ enabled: false }));

    expectUnavailable(await request(app).post('/api/oauth/web/exchange').send({ code: 'x'.repeat(43) }));

    // Requests that need no database keep working.
    expect((await request(app).get('/api/auth/get-session')).body).toBeNull();
    expect((await request(app).get('/api/auth/providers')).status).toBe(200);
    expect((await request(app).get('/api/protected/whoami')).status).toBe(401);
  }, 120_000);

  it('does not count sign-in attempts made during the outage as wrong passwords', async () => {
    // Far more attempts than the failed-sign-in limit for one account.
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const res = await request(app).post('/api/auth/sign-in/email').send({ email: user.email, password: 'correct horse 42' });
      expect(res.status).toBe(503);
    }
  }, 120_000);

  it('the same token works again once the database is back; nothing was lost or half-created', async () => {
    await server.start();

    let res;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      res = await request(app).get('/api/protected/whoami').set(authHeader(user.token));
      if (res.status === 200) break;
      expect(res.status).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(user.id);

    const viaCookie = await request(app).get('/api/auth/get-session').set('Cookie', `${SESSION_COOKIE}=${user.token}`);
    expect(viaCookie.body.user.id).toBe(user.id);
    expect((await request(app).get('/api/admin/auth/check').set(authHeader(admin.token))).status).toBe(200);

    const signIn = await request(app).post('/api/auth/sign-in/email').send({ email: user.email, password: 'correct horse 42' });
    expect(signIn.status).toBe(200);

    const { rows: users } = await getPool().query(`SELECT 1 FROM "user" WHERE email = 'during-outage@example.test'`);
    expect(users).toHaveLength(0);
    const { rows: named } = await getPool().query('SELECT name FROM "user" WHERE id = $1', [user.id]);
    expect(named[0].name).toBe('Test User');
  }, 120_000);
});
