import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as betterAuthApi from 'better-auth/api';

// --- Mocks ---------------------------------------------------------------
// Mirror the server-side API surface of the installed Better Auth (1.6.x):
// `forgetPassword` was removed in favour of `requestPasswordReset`.
const requestPasswordReset = vi.fn();
const resetPassword = vi.fn();
vi.mock('../config/better-auth.config.js', () => ({
  auth: { api: { requestPasswordReset, resetPassword } },
}));

// What the database probe reports when Better Auth fails without saying why.
let database = { ok: true };
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkDatabase: vi.fn(async () => database),
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
}));

vi.mock('../services/deviceFingerprint.service.js', () => ({
  default: { trackDevice: vi.fn() },
}));

const { default: betterAuthRouter } = await import('../routes/better-auth.routes.js');
const { resetAllLimiters } = await import('../middleware/rateLimiter.middleware.js');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/auth', betterAuthRouter);
  return a;
}

beforeEach(async () => {
  requestPasswordReset.mockReset();
  resetPassword.mockReset();
  database = { ok: true };
  await resetAllLimiters();
});

describe('Better Auth API surface', () => {
  it('exposes requestPasswordReset (forgetPassword no longer exists)', () => {
    expect(typeof betterAuthApi.requestPasswordReset).toBe('function');
    expect(betterAuthApi.forgetPassword).toBeUndefined();
  });
});

describe('POST /api/auth/forget-password', () => {
  it('forwards the normalised email to auth.api.requestPasswordReset and never a client-chosen redirect', async () => {
    requestPasswordReset.mockResolvedValue({ status: true, message: 'ok' });

    const res = await request(app())
      .post('/api/auth/forget-password')
      .send({ email: '  User@Example.com ', redirectTo: 'https://evil.example/collect' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: true, message: 'ok' });
    expect(requestPasswordReset).toHaveBeenCalledTimes(1);
    expect(requestPasswordReset.mock.calls[0][0].body).toEqual({ email: 'user@example.com' });
  });

  it('returns 400 with the error message when Better Auth rejects the request', async () => {
    requestPasswordReset.mockRejectedValue(Object.assign(new Error('Reset password isn\'t enabled'), { statusCode: 400 }));

    const res = await request(app())
      .post('/api/auth/forget-password')
      .send({ email: 'user@example.com' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Reset password isn\'t enabled');
  });

  it('answers a retryable 503 when the failure is the database being unreachable', async () => {
    database = { ok: false, transient: true };
    requestPasswordReset.mockRejectedValue(new Error('Failed query'));

    const res = await request(app())
      .post('/api/auth/forget-password')
      .send({ email: 'user@example.com' });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  });

  it('rejects a body without a valid email before calling Better Auth', async () => {
    const res = await request(app()).post('/api/auth/forget-password').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Validation failed');
    expect(requestPasswordReset).not.toHaveBeenCalled();
  });

  it('limits how many reset emails one client can request for one address', async () => {
    requestPasswordReset.mockResolvedValue({ status: true });
    const instance = app();
    const statuses = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      statuses.push((await request(instance).post('/api/auth/forget-password').send({ email: 'user@example.com' })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    expect(requestPasswordReset).toHaveBeenCalledTimes(5);
    // Someone else's address is counted separately.
    expect((await request(instance).post('/api/auth/forget-password').send({ email: 'other@example.com' })).status).toBe(200);
  });
});

describe('POST /api/auth/reset-password', () => {
  it('forwards token + newPassword to auth.api.resetPassword, the password exactly as typed', async () => {
    resetPassword.mockResolvedValue({ status: true });

    const res = await request(app())
      .post('/api/auth/reset-password')
      .send({ token: 'abc123', newPassword: '  N3w <Passw0rd>! ' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: true });
    expect(resetPassword).toHaveBeenCalledWith(
      expect.objectContaining({ body: { token: 'abc123', newPassword: '  N3w <Passw0rd>! ' } }),
    );
  });

  it('refuses a password that is too short or too common without spending the token', async () => {
    for (const newPassword of ['short', 'password123']) {
      const res = await request(app()).post('/api/auth/reset-password').send({ token: 'abc123', newPassword });
      expect(res.status).toBe(400);
    }
    expect(resetPassword).not.toHaveBeenCalled();
  });

  it('returns 400 with the reason when the token is invalid or expired', async () => {
    resetPassword.mockRejectedValue(Object.assign(new Error('Invalid token'), {
      status: 'BAD_REQUEST', statusCode: 400, body: { code: 'INVALID_TOKEN', message: 'Invalid token' },
    }));

    const res = await request(app()).post('/api/auth/reset-password').send({ token: 'expired', newPassword: 'N3wPassw0rd!' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Invalid token');
  });
});
