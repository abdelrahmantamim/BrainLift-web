import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DbUnavailableError } from '../db/errors.js';

// token -> session data, or an Error to throw
let sessions = {};
const getSessionByToken = vi.fn(async (token) => {
  const found = sessions[token];
  if (found instanceof Error) throw found;
  return found ?? null;
});
vi.mock('../utils/better-auth-session.js', () => ({
  getSessionByToken,
  getExpiredSessionByToken: vi.fn(async () => null),
  extractToken: (req) => {
    const header = req.headers?.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
  },
}));

const { requireAdmin, requireAuth, adminAuthMiddleware } = await import('../middleware/auth.middleware.js');
const adminAuth = await import('../middleware/adminAuth.middleware.js');
const adminMiddleware = await import('../middleware/admin.middleware.js');

const sessionOf = (role) => ({
  user: { id: '6f1d0c1e-58a8-4b8c-9d0a-0d9f0f5a2b11', email: 'person@example.com', name: 'Person', role },
  session: { id: 's1', token: 't', userId: '6f1d0c1e-58a8-4b8c-9d0a-0d9f0f5a2b11' },
  profileExists: true,
});

function run(middleware, req) {
  return new Promise((resolve) => {
    const headers = {};
    const res = {
      statusCode: 200,
      headersSent: false,
      set(name, value) { headers[name.toLowerCase()] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body, headers, nexted: false, req }); },
    };
    middleware(req, res, () => resolve({ statusCode: 200, nexted: true, req }));
  });
}

const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });

beforeEach(() => {
  sessions = {};
  getSessionByToken.mockClear();
});

describe('requireAdmin', () => {
  it('allows a session whose user has role admin in the database', async () => {
    sessions.good = sessionOf('admin');
    const out = await run(requireAdmin, bearer('good'));
    expect(out.nexted).toBe(true);
    expect(out.req.adminId).toBe(sessions.good.user.id);
    expect(out.req.admin).toMatchObject({ id: sessions.good.user.id, email: 'person@example.com', role: 'admin' });
    expect(out.req.userId).toBe(sessions.good.user.id);
  });

  it('denies a signed-in user without the role — whatever their email address', async () => {
    sessions.user = sessionOf('user');
    sessions.user.user.email = 'attacker@getbrainlift.app';
    const out = await run(requireAdmin, bearer('user'));
    expect(out.statusCode).toBe(403);
    expect(out.body.error.code).toBe('ADMIN_REQUIRED');
  });

  it.each([undefined, null, '', 'Admin', 'administrator', 'superuser'])('denies role %j', async (role) => {
    sessions.odd = sessionOf(role);
    const out = await run(requireAdmin, bearer('odd'));
    expect(out.statusCode).toBe(403);
  });

  it('rejects an unauthenticated request and an unknown token with 401', async () => {
    expect((await run(requireAdmin, { headers: {} })).statusCode).toBe(401);
    expect((await run(requireAdmin, bearer('never-issued'))).statusCode).toBe(401);
  });

  it('does not trust a req.user that the session lookup did not put there', async () => {
    const forged = { headers: {}, user: { id: 'x', email: 'admin@example.com', role: 'admin' }, userId: 'x' };
    expect((await run(requireAdmin, forged)).statusCode).toBe(401);

    sessions.user = sessionOf('user');
    const upgraded = { ...bearer('user'), user: { id: 'x', role: 'admin' } };
    expect((await run(requireAdmin, upgraded)).statusCode).toBe(403);
  });

  it('reuses the lookup requireAuth just made instead of repeating it', async () => {
    sessions.good = sessionOf('admin');
    const first = await run(requireAuth, bearer('good'));
    expect(first.nexted).toBe(true);
    const second = await run(requireAdmin, first.req);
    expect(second.nexted).toBe(true);
    expect(getSessionByToken).toHaveBeenCalledTimes(1);
  });

  it('answers a retryable 503, not 401 or 403, when the database cannot be reached', async () => {
    sessions.good = new DbUnavailableError();
    const out = await run(requireAdmin, bearer('good'));
    expect(out.statusCode).toBe(503);
    expect(out.headers['retry-after']).toBe('5');
    expect(out.body).toEqual({
      error: {
        message: 'The service is temporarily unavailable. Please try again.',
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
      },
    });
  });

  it('is the one check behind every admin middleware name', () => {
    expect(adminAuthMiddleware).toBe(requireAdmin);
    expect(adminAuth.requireAdminAuth).toBe(requireAdmin);
    expect(adminAuth.requireSessionAdmin).toBe(requireAdmin);
    expect(adminMiddleware.requireAdmin).toBe(requireAdmin);
  });
});

describe('requireAuth', () => {
  it('sets req.userId to the user id and nothing else stands in for it', async () => {
    sessions.good = sessionOf('user');
    const out = await run(requireAuth, bearer('good'));
    expect(out.nexted).toBe(true);
    expect(out.req.userId).toBe(out.req.user.id);
    expect(out.req.user.uuid).toBeUndefined();
  });

  it('answers 503 for an outage and 401 only when the session really is not there', async () => {
    sessions.down = new DbUnavailableError();
    expect((await run(requireAuth, bearer('down'))).statusCode).toBe(503);
    const unknown = await run(requireAuth, bearer('unknown'));
    expect(unknown.statusCode).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_SESSION');
    const none = await run(requireAuth, { headers: {} });
    expect(none.statusCode).toBe(401);
    expect(none.body.error.code).toBe('AUTH_REQUIRED');
  });
});
