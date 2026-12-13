import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const redisStore = new Map();
const clearCachePattern = vi.fn(async (pattern) => {
  const prefix = pattern.replace(/\*+$/, '');
  for (const key of redisStore.keys()) {
    if (key.startsWith(prefix)) redisStore.delete(key);
  }
});

vi.mock('../config/redis.config.js', () => ({
  getCache: vi.fn(async (key) => redisStore.get(key)),
  setCache: vi.fn(async (key, value) => redisStore.set(key, value)),
  deleteCache: vi.fn(async (key) => redisStore.delete(key)),
  clearCachePattern,
}));

// No database in this test: say it is reachable, so a cached answer is served.
vi.mock('../db/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  databaseStatus: () => ({ ok: true }),
}));

vi.mock('../config/services.config.js', () => ({
  getDb: vi.fn(),
}));

vi.mock('../middleware/auth.middleware.js', () => ({
  requireAuth: vi.fn((_req, _res, next) => next()),
}));

vi.mock('../services/activityTracking.service.js', () => ({
  default: {},
}));

vi.mock('../utils/serverLogger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
  },
}));

const { default: statsRouter } = await import('../routes/stats.routes.js');
const { cacheMiddleware, clearDashboardCache } = await import('../middleware/cache.middleware.js');

function dashboardCacheHandler() {
  const dashboardRoute = statsRouter.stack.find(
    (layer) => layer.route?.path === '/dashboard' && layer.route.methods.get,
  );
  return dashboardRoute.route.stack[0].handle;
}

function response() {
  return {
    statusCode: 200,
    set: vi.fn(),
    vary: vi.fn(),
    json: vi.fn(),
  };
}

describe('dashboard cache invalidation', () => {
  beforeEach(() => {
    redisStore.clear();
    clearCachePattern.mockClear();
  });

  it('stores dashboard responses in the namespace cleared after activity updates', async () => {
    const cache = dashboardCacheHandler();
    const request = {
      method: 'GET',
      path: '/dashboard',
      query: {},
      userId: 'user-123',
    };
    const firstResponse = response();
    const firstNext = vi.fn();

    await cache(request, firstResponse, firstNext);
    firstResponse.json({ user: { totalXP: 1046 } });

    expect(firstNext).toHaveBeenCalledOnce();
    expect(redisStore.get('dashboard:user-123:GET:/dashboard:{}')).toEqual({
      user: { totalXP: 1046 },
    });

    await clearDashboardCache('user-123');

    expect(clearCachePattern).toHaveBeenCalledWith('dashboard:user-123:*');
    expect(redisStore.size).toBe(0);

    const secondNext = vi.fn();
    await cache(request, response(), secondNext);
    expect(secondNext).toHaveBeenCalledOnce();
  });
});

describe('cached answers in a browser shared by two accounts', () => {
  beforeEach(() => {
    redisStore.clear();
  });

  it('are marked as depending on who asks, on a first answer and on a cached one', async () => {
    const app = express();
    // What CORS has already said about the answer must stay.
    app.use((_req, res, next) => {
      res.vary('Origin');
      next();
    });
    app.use((req, _res, next) => {
      req.userId = req.get('authorization') === 'Bearer token-of-b' ? 'user-b' : 'user-a';
      next();
    });
    app.get('/dashboard', cacheMiddleware({ ttl: 300, prefix: 'dashboard' }), (req, res) => res.json({ user: { id: req.userId } }));

    const first = await request(app).get('/dashboard').set('Authorization', 'Bearer token-of-a');
    const again = await request(app).get('/dashboard').set('Authorization', 'Bearer token-of-a');
    const other = await request(app).get('/dashboard').set('Authorization', 'Bearer token-of-b');

    expect([first.headers['x-cache'], again.headers['x-cache'], other.headers['x-cache']]).toEqual(['MISS', 'HIT', 'MISS']);
    expect([first.body.user.id, again.body.user.id, other.body.user.id]).toEqual(['user-a', 'user-a', 'user-b']);
    // The browser must ask again before reusing an answer, and is told that
    // another Authorization header or cookie means another answer.
    for (const response of [first, again, other]) {
      expect(response.headers['cache-control']).toBe('private, no-cache');
      const vary = response.headers.vary.split(',').map((name) => name.trim().toLowerCase());
      expect(vary).toEqual(expect.arrayContaining(['origin', 'authorization', 'cookie']));
    }
  });
});
