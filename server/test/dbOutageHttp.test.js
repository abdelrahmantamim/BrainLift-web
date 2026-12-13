import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'node:events';
import { DbQueryError, DbUnavailableError } from '../db/errors.js';
import {
  dbOutageGuard,
  isDbUnavailable,
  noteDbUnavailable,
  respondIfDbUnavailable,
  sendDbUnavailable,
  SERVICE_UNAVAILABLE_BODY,
} from '../db/http.js';
import { installProcessGuards, isConnectionError } from '../db/processGuards.js';
import { asyncHandler, sanitizeError } from '../middleware/errorSanitizer.middleware.js';

const UNAVAILABLE = {
  error: {
    message: 'The service is temporarily unavailable. Please try again.',
    code: 'SERVICE_UNAVAILABLE',
    retryable: true,
  },
};

// Stands in for a table-helper / query() call that fails because the database is unreachable.
async function failingLookup() {
  await Promise.resolve();
  noteDbUnavailable();
  return { data: null, error: Object.assign(new DbUnavailableError(), { details: null, hint: null }) };
}

function appWith(register) {
  const app = express();
  app.use(express.json());
  app.use(dbOutageGuard);
  register(app);
  app.use(sanitizeError);
  return app;
}

function expectUnavailable(response) {
  expect(response.status).toBe(503);
  expect(response.headers['retry-after']).toBe('5');
  expect(response.body).toEqual(UNAVAILABLE);
}

describe('503 envelope', () => {
  it('is the documented body', () => {
    expect(SERVICE_UNAVAILABLE_BODY).toEqual(UNAVAILABLE);
  });

  it('isDbUnavailable recognises thrown errors and helper results, not ordinary failures', () => {
    expect(isDbUnavailable(new DbUnavailableError())).toBe(true);
    expect(isDbUnavailable({ code: 'SERVICE_UNAVAILABLE', retryable: true, message: 'x' })).toBe(true);
    expect(isDbUnavailable(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isDbUnavailable(new DbQueryError({ message: 'no rows', code: 'PGRST116' }))).toBe(false);
    expect(isDbUnavailable(new DbQueryError({ message: 'dup', code: '23505' }))).toBe(false);
    expect(isDbUnavailable(null)).toBe(false);
    expect(isDbUnavailable(undefined)).toBe(false);
  });

  it('sendDbUnavailable / respondIfDbUnavailable answer 503 + Retry-After', async () => {
    const app = express();
    app.get('/a', (req, res) => sendDbUnavailable(res));
    app.get('/b', (req, res) => {
      if (respondIfDbUnavailable(new DbUnavailableError(), res)) return;
      res.json({ wrong: true });
    });
    app.get('/c', (req, res) => {
      if (respondIfDbUnavailable(new Error('other'), res)) return;
      res.json({ fine: true });
    });
    expectUnavailable(await request(app).get('/a'));
    expectUnavailable(await request(app).get('/b'));
    expect((await request(app).get('/c')).body).toEqual({ fine: true });
  });
});

describe('sanitizeError', () => {
  it('maps a thrown DbUnavailableError to 503, in any environment', async () => {
    const app = appWith((api) => {
      api.get('/thrown', asyncHandler(async () => { throw new DbUnavailableError(); }));
      api.get('/raw', asyncHandler(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }));
      api.get('/result', asyncHandler(async () => {
        const { error } = await failingLookup();
        if (error) throw error;
      }));
    });
    for (const env of ['production', 'development', 'test']) {
      vi.stubEnv('NODE_ENV', env);
      expectUnavailable(await request(app).get('/thrown'));
      expectUnavailable(await request(app).get('/raw'));
      expectUnavailable(await request(app).get('/result'));
    }
    vi.unstubAllEnvs();
  });

  it('still treats a rethrown query error as a 500, not as the query layer status', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const app = appWith((api) => {
      api.get('/dup', asyncHandler(async () => { throw new DbQueryError({ message: 'duplicate key value violates unique constraint "x"', code: '23505' }); }));
    });
    const response = await request(app).get('/dup');
    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe('Internal server error');
    expect(response.body.error.retryable).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('says so when AI is not configured', async () => {
    const { AiUnavailableError } = await import('../config/aiAvailability.js');
    const app = appWith((api) => {
      api.get('/ai', asyncHandler(async () => { throw new AiUnavailableError('openai'); }));
    });
    const response = await request(app).get('/ai');
    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({ code: 'AI_NOT_CONFIGURED', message: 'AI features are not configured on this server.' });
  });
});

describe('dbOutageGuard', () => {
  const app = appWith((api) => {
    api.get('/not-found', async (req, res) => {
      const { data, error } = await failingLookup();
      if (error || !data) return res.status(404).json({ error: { message: 'Not found' } });
      return res.json(data);
    });
    api.get('/unauthorized', async (req, res) => {
      const { data } = await failingLookup();
      if (!data) return res.status(401).json({ error: { message: 'Authentication required' } });
      return res.json(data);
    });
    api.get('/paywall', async (req, res) => {
      await failingLookup();
      return res.status(402).json({ error: { code: 'WEB_PAID_ONLY' } });
    });
    api.get('/empty', async (req, res) => {
      const { data } = await failingLookup();
      return res.json({ items: data || [] });
    });
    api.get('/generic-500', async (req, res) => {
      const { error } = await failingLookup();
      if (error) return res.status(500).json({ success: false, error: 'Failed' });
      return res.json({});
    });
    api.get('/send-status', async (req, res) => {
      await failingLookup();
      return res.sendStatus(403);
    });
    api.get('/healthy', async (req, res) => res.json({ ok: true }));
    api.get('/healthy-404', async (req, res) => res.status(404).json({ error: { message: 'Not found' } }));
    api.get('/stream', async (req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.flushHeaders();
      await failingLookup();
      res.write('data: partial\n\n');
      res.end();
    });
  });

  it.each(['/not-found', '/unauthorized', '/paywall', '/empty', '/generic-500', '/send-status'])(
    'replaces whatever %s sends after a failed lookup with the 503 envelope',
    async (path) => {
      expectUnavailable(await request(app).get(path));
    },
  );

  it('leaves requests that did not hit an outage alone (they started after the last failure)', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const ok = await request(app).get('/healthy');
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    const missing = await request(app).get('/healthy-404');
    expect(missing.status).toBe(404);
    expect(missing.headers['retry-after']).toBeUndefined();
  });

  it('does not touch a response that is already streaming', async () => {
    const response = await request(app).get('/stream');
    expect(response.status).toBe(200);
    expect(response.text).toContain('data: partial');
  });

  it('keeps concurrent requests apart', async () => {
    const [failed, fine] = await Promise.all([request(app).get('/empty'), request(app).get('/healthy')]);
    expectUnavailable(failed);
    expect(fine.status).toBe(200);
    expect(fine.body).toEqual({ ok: true });
  });
});

describe('tier and limit middleware during an outage', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../config/services.config.js');
    vi.doUnmock('../services/featureUsage.service.js');
  });

  const outageClient = () => {
    const chain = {};
    for (const method of ['select', 'eq', 'single', 'maybeSingle', 'upsert']) chain[method] = () => chain;
    chain.then = (resolve) => resolve({ data: null, error: Object.assign(new DbUnavailableError(), { details: null, hint: null }) });
    return { from: () => chain, rpc: async () => ({ data: null, error: new DbUnavailableError() }) };
  };

  const run = (middleware, req) => new Promise((resolve) => {
    const headers = {};
    const res = {
      statusCode: 200,
      headersSent: false,
      set(name, value) { headers[name.toLowerCase()] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body, headers, nexted: false }); return this; },
      once() {},
    };
    middleware(req, res, () => resolve({ nexted: true }));
  });

  it('requirePaidWeb answers 503 — not 402 "free tier", not 401, not 500', async () => {
    vi.doMock('../config/services.config.js', () => ({ getDb: outageClient }));
    const { requirePaidWeb } = await import('../middleware/requirePaidWeb.middleware.js');
    const out = await run(requirePaidWeb, { session: { platform: 'web' }, userId: 'u1', headers: {} });
    expect(out.status).toBe(503);
    expect(out.headers['retry-after']).toBe('5');
    expect(out.body).toEqual(UNAVAILABLE);
  });

  it('checkSubscriptionLimit answers 503 instead of assuming the free tier or failing open', async () => {
    vi.doMock('../config/services.config.js', () => ({ getDb: outageClient }));
    const { checkSubscriptionLimit, getSubscriptionInfo } = await import('../middleware/subscriptionLimits.middleware.js');
    const out = await run(checkSubscriptionLimit('quiz'), { method: 'POST', userId: 'u1', headers: {} });
    expect(out.nexted).toBe(false);
    expect(out.status).toBe(503);
    expect(out.body).toEqual(UNAVAILABLE);
    // The info endpoint's helper propagates the outage instead of reporting a free plan.
    await expect(getSubscriptionInfo('u1')).rejects.toBeInstanceOf(DbUnavailableError);
  });

  it('checkSubscriptionLimit answers 503 when the usage reservation hits the outage', async () => {
    const client = {
      from: (table) => {
        const chain = {};
        for (const method of ['select', 'eq', 'single']) chain[method] = () => chain;
        chain.then = (resolve) => resolve(table === 'profiles'
          ? { data: { subscription_tier: 'premium', subscription_end_date: null }, error: null }
          : { data: { value: { premium: { quiz: { limit: 5, period: 'daily' } } } }, error: null });
        return chain;
      },
    };
    vi.doMock('../config/services.config.js', () => ({ getDb: () => client }));
    vi.doMock('../services/featureUsage.service.js', () => ({
      reserveFeatureUsage: async () => { throw new DbUnavailableError(); },
      finalizeFeatureUsage: async () => true,
      releaseFeatureUsage: async () => true,
    }));
    const { checkSubscriptionLimit } = await import('../middleware/subscriptionLimits.middleware.js');
    const out = await run(checkSubscriptionLimit('quiz'), { method: 'POST', userId: 'u1', headers: {} });
    expect(out.nexted).toBe(false);
    expect(out.status).toBe(503);
  });
});

describe('process guards', () => {
  const setup = () => {
    const target = new EventEmitter();
    const logger = { error: vi.fn() };
    const onFatal = vi.fn();
    const uninstall = installProcessGuards({ logger, onFatal, target });
    return { target, logger, onFatal, uninstall };
  };

  it('keeps the process alive for connection failures', () => {
    const { target, logger, onFatal } = setup();
    target.emit('uncaughtException', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    target.emit('uncaughtException', new Error('Connection terminated unexpectedly'));
    target.emit('unhandledRejection', new DbUnavailableError());
    target.emit('unhandledRejection', Object.assign(new Error('terminating connection'), { code: '57P01' }));
    expect(onFatal).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(4);
  });

  it('keeps serving after an unhandled rejection but still stops for an uncaught programming error', () => {
    const { target, logger, onFatal } = setup();
    target.emit('unhandledRejection', new TypeError('x is not a function'));
    expect(onFatal).not.toHaveBeenCalled();
    const bug = new TypeError('cannot read properties of undefined');
    target.emit('uncaughtException', bug);
    expect(onFatal).toHaveBeenCalledWith(bug);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('can be uninstalled', () => {
    const { target, uninstall } = setup();
    uninstall();
    expect(target.listenerCount('uncaughtException')).toBe(0);
    expect(target.listenerCount('unhandledRejection')).toBe(0);
  });

  it('classifies connection errors', () => {
    expect(isConnectionError(Object.assign(new Error('x'), { code: 'EPIPE' }))).toBe(true);
    expect(isConnectionError(new Error('wrapped', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }))).toBe(true);
    expect(isConnectionError(new RangeError('bad'))).toBe(false);
    expect(isConnectionError(undefined)).toBe(false);
  });
});

describe('startup configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('requires only DATABASE_URL and BETTER_AUTH_SECRET outside development', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', 'postgresql://app@db.example.test/app');
    vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(32));
    for (const name of ['OPENAI_API_KEY', 'GOOGLE_API_KEY', 'JWT_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY']) vi.stubEnv(name, '');
    const { validateEnvironment } = await import('../config/environments.js');
    validateEnvironment();
    expect(exit).not.toHaveBeenCalled();

    vi.stubEnv('DATABASE_URL', '');
    validateEnvironment();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts without AI keys; using the client then fails with a 503-class error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('DATABASE_URL', '');
    const services = await import('../config/services.config.js');
    expect(() => services.initializeServices()).not.toThrow();
    expect(services.isAiConfigured()).toBe(false);
    const openai = services.getOpenAI();
    await expect(openai.chat.completions.create({ model: 'x', messages: [] })).rejects.toMatchObject({
      name: 'AiUnavailableError', status: 503, code: 'AI_NOT_CONFIGURED',
    });
    await expect(openai.responses.create({})).rejects.toBeInstanceOf(services.AiUnavailableError);

    const app = express();
    app.post('/ai', services.requireAiConfigured, (req, res) => res.json({ ok: true }));
    const response = await request(app).post('/ai');
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('AI_NOT_CONFIGURED');
  });

  it('the database client is the shared helper and has no hosted-backend dependency', async () => {
    const services = await import('../config/services.config.js');
    const database = await import('../config/database.config.js');
    const { db } = await import('../db/index.js');
    expect(services.getDb()).toBe(db);
    expect(database.getDatabase()).toBe(db);
    expect(database.initializeDatabase()).toBe(db);
  });
});
