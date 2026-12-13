// Rate limiting rules, exercised with stub handlers (no database):
// who a request is counted against, what counts as a failure, and what a
// refusal looks like. The real sign-in endpoints are covered in
// test/integration/ratelimitClassroom.itest.js.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { getRateLimitConfig, resetRateLimitConfig, updateRateLimitConfig } from '../config/rateLimitConfig.js';
import {
  apiLimiter, authLimiter, clientAddress, generationLimiter, markCredentialsRejected, resetAllLimiters,
  resetKeyAcrossAllLimiters, signInLimiter, signUpLimiter, uploadLimiter,
} from '../middleware/rateLimiter.middleware.js';

const SCHOOL = '203.0.113.7';
const HOME = '198.51.100.24';
const PASSWORD = 'the right password';

function buildApp({ trustProxy = 1 } = {}) {
  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(cookieParser());
  app.use(express.json());
  // Stand-in for requireAuth: "Bearer user:<id>" is a signed-in user.
  app.use((req, res, next) => {
    const match = /^Bearer user:(.+)$/.exec(req.headers.authorization || '');
    if (match) req.userId = match[1];
    next();
  });
  app.use('/api/', apiLimiter);

  app.post('/api/sign-in', signInLimiter, (req, res) => {
    if (req.body.outage) return res.status(503).json({ error: { message: 'unavailable' } });
    if (req.body.password === PASSWORD) return res.json({ token: 'session' });
    markCredentialsRejected(res);
    return res.status(400).json({ error: { message: 'Invalid email or password' } });
  });
  app.post('/api/sign-up', signUpLimiter, (req, res) => res.json({ ok: true }));
  app.post('/api/redeem', authLimiter, (req, res) => (req.body.code === 'good' ? res.json({ ok: true }) : res.status(400).json({ error: { message: 'bad code' } })));
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  app.use('/api/files', uploadLimiter, express.Router().get('/', (req, res) => res.json([])).post('/upload', (req, res) => res.json({ ok: true })));
  app.use('/api/quiz', generationLimiter, express.Router()
    .get('/:id', (req, res) => res.json({}))
    .post('/:id/attempts', (req, res) => res.json({}))
    .post('/generate', (req, res) => res.json({})));
  return app;
}

const signIn = (app, address, email, password, extra = {}) => request(app)
  .post('/api/sign-in').set('X-Forwarded-For', address).send({ email, password, ...extra });

function expectRateLimited(res) {
  expect(res.status).toBe(429);
  const retryAfter = Number(res.headers['retry-after']);
  expect(Number.isInteger(retryAfter) && retryAfter > 0).toBe(true);
  expect(res.body).toEqual({
    error: { message: expect.any(String), code: 'RATE_LIMITED', retryAfter, retryable: true },
  });
}

const LIMITER_TYPES = ['api', 'auth', 'signInAccount', 'signInAddress', 'signUp', 'passwordResetRequest', 'upload', 'generation'];

beforeEach(async () => {
  for (const type of LIMITER_TYPES) resetRateLimitConfig(type);
  await resetAllLimiters();
});

afterEach(() => {
  for (const type of LIMITER_TYPES) resetRateLimitConfig(type);
});

describe('defaults', () => {
  it('count only failures on every credential limiter, and leave room for a classroom', () => {
    for (const type of ['auth', 'signInAccount', 'signInAddress']) {
      expect(getRateLimitConfig(type).skipSuccessfulRequests).toBe(true);
    }
    // Forty students mistyping twice each must fit several times over.
    expect(getRateLimitConfig('signInAddress').max).toBeGreaterThanOrEqual(160);
    expect(getRateLimitConfig('signInAccount').max).toBeGreaterThanOrEqual(5);
    expect(getRateLimitConfig('signInAccount').max).toBeLessThanOrEqual(20);
    expect(getRateLimitConfig('signUp').max).toBeGreaterThanOrEqual(40);
  });
});

describe('sign-in: forty students behind one address', () => {
  it('all get in, typos included, and can do it again next lesson', async () => {
    const app = buildApp();
    for (let lesson = 0; lesson < 3; lesson += 1) {
      const outcomes = await Promise.all(Array.from({ length: 40 }, async (unused, index) => {
        const email = `student${index}@example.com`;
        const typoOne = await signIn(app, SCHOOL, email, 'typo');
        const typoTwo = await signIn(app, SCHOOL, email, 'typo again');
        const good = await signIn(app, SCHOOL, email, PASSWORD);
        return [typoOne.status, typoTwo.status, good.status];
      }));
      for (const outcome of outcomes) expect(outcome).toEqual([400, 400, 200]);
    }
  });

  it('forty new accounts can be created from one address in one sitting', async () => {
    const app = buildApp();
    const statuses = await Promise.all(Array.from({ length: 40 }, () => request(app).post('/api/sign-up').set('X-Forwarded-For', SCHOOL).send({}).then((res) => res.status)));
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it('successful sign-ins are not counted at all', async () => {
    updateRateLimitConfig('signInAddress', { max: 50 });
    const app = buildApp();
    const limit = getRateLimitConfig('signInAddress').max;
    for (let attempt = 0; attempt < limit + 20; attempt += 1) {
      expect((await signIn(app, SCHOOL, `student${attempt % 40}@example.com`, PASSWORD)).status).toBe(200);
    }
  });
});

describe('sign-in: guessing is stopped', () => {
  it('per account and address after the allowed failures, without touching anyone else', async () => {
    const app = buildApp();
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, SCHOOL, 'victim@example.com', `guess-${attempt}`)).status).toBe(400);
    }
    expectRateLimited(await signIn(app, SCHOOL, 'victim@example.com', 'another guess'));
    expectRateLimited(await signIn(app, SCHOOL, ' Victim@Example.com ', PASSWORD));

    expect((await signIn(app, SCHOOL, 'classmate@example.com', PASSWORD)).status).toBe(200);
    expect((await signIn(app, HOME, 'victim@example.com', PASSWORD)).status).toBe(200);
  });

  it('refused attempts do not extend the lock or count against the address', async () => {
    updateRateLimitConfig('signInAddress', { max: 50 });
    const app = buildApp();
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit; attempt += 1) await signIn(app, SCHOOL, 'victim@example.com', 'guess');
    // Hammering a locked account…
    for (let attempt = 0; attempt < getRateLimitConfig('signInAddress').max; attempt += 1) {
      expect((await signIn(app, SCHOOL, 'victim@example.com', 'guess')).status).toBe(429);
    }
    // …does not use up the address's budget for everyone else.
    expect((await signIn(app, SCHOOL, 'classmate@example.com', 'typo')).status).toBe(400);
    expect((await signIn(app, SCHOOL, 'classmate@example.com', PASSWORD)).status).toBe(200);
  });

  it('per address across many accounts (password spraying)', async () => {
    updateRateLimitConfig('signInAddress', { max: 50 });
    const app = buildApp();
    const limit = getRateLimitConfig('signInAddress').max;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, HOME, `target${attempt}@example.com`, 'Spring2024!')).status).toBe(400);
    }
    expectRateLimited(await signIn(app, HOME, 'one-more@example.com', 'Spring2024!'));
    // Even a correct password waits out the address lock…
    expectRateLimited(await signIn(app, HOME, 'someone@example.com', PASSWORD));
    // …but only at that address.
    expect((await signIn(app, SCHOOL, 'someone@example.com', PASSWORD)).status).toBe(200);
  });

  it('a correct sign-in clears that account\'s earlier typos', async () => {
    const app = buildApp();
    const limit = getRateLimitConfig('signInAccount').max;
    for (let round = 0; round < 4; round += 1) {
      for (let attempt = 0; attempt < limit - 1; attempt += 1) await signIn(app, SCHOOL, 'clumsy@example.com', 'typo');
      expect((await signIn(app, SCHOOL, 'clumsy@example.com', PASSWORD)).status).toBe(200);
    }
  });

  it('outages and other non-credential failures are not counted as wrong passwords', async () => {
    const app = buildApp();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      expect((await signIn(app, SCHOOL, 'patient@example.com', PASSWORD, { outage: true })).status).toBe(503);
    }
    expect((await signIn(app, SCHOOL, 'patient@example.com', 'typo')).status).toBe(400);
    expect((await signIn(app, SCHOOL, 'patient@example.com', PASSWORD)).status).toBe(200);
  });
});

describe('which address is counted', () => {
  it('with no trusted proxy, X-Forwarded-For is ignored entirely', async () => {
    const app = buildApp({ trustProxy: false });
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, `10.1.1.${attempt}`, 'victim@example.com', 'guess')).status).toBe(400);
    }
    expectRateLimited(await signIn(app, '10.2.2.2', 'victim@example.com', 'guess'));
  });

  it('behind one proxy, only the entry that proxy added counts', async () => {
    const app = buildApp({ trustProxy: 1 });
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, `10.1.1.${attempt}, ${SCHOOL}`, 'victim@example.com', 'guess')).status).toBe(400);
    }
    expectRateLimited(await signIn(app, `10.2.2.2, ${SCHOOL}`, 'victim@example.com', 'guess'));
  });

  it('groups an IPv6 subscriber by /64 and unwraps IPv4-mapped addresses', () => {
    expect(clientAddress({ ip: '2001:db8:abcd:12:1:2:3:4' })).toBe('2001:db8:abcd:12::/64');
    expect(clientAddress({ ip: '2001:db8:abcd:12:ffff:ffff:ffff:ffff' })).toBe('2001:db8:abcd:12::/64');
    expect(clientAddress({ ip: '2001:0db8:abcd:0012::1' })).toBe('2001:db8:abcd:12::/64');
    expect(clientAddress({ ip: '2001:db8:abcd:13::1' })).not.toBe('2001:db8:abcd:12::/64');
    expect(clientAddress({ ip: '::1' })).toBe('0:0:0:0::/64');
    expect(clientAddress({ ip: '::ffff:203.0.113.7' })).toBe('203.0.113.7');
    expect(clientAddress({ ip: '203.0.113.7' })).toBe('203.0.113.7');
    expect(clientAddress({ socket: { remoteAddress: '198.51.100.1' } })).toBe('198.51.100.1');
    expect(clientAddress({})).toBe('unknown');
  });
});

describe('other credential endpoints (authLimiter)', () => {
  it('count failures only, per user when signed in and per address otherwise', async () => {
    const app = buildApp();
    const limit = getRateLimitConfig('auth').max;
    const redeem = (code, { address = SCHOOL, user } = {}) => {
      const call = request(app).post('/api/redeem').set('X-Forwarded-For', address).send({ code });
      return user ? call.set('Authorization', `Bearer user:${user}`) : call;
    };

    for (let attempt = 0; attempt < limit + 10; attempt += 1) expect((await redeem('good')).status).toBe(200);
    for (let attempt = 0; attempt < limit; attempt += 1) expect((await redeem('bad', { user: 'u1' })).status).toBe(400);
    expectRateLimited(await redeem('bad', { user: 'u1' }));

    // Another signed-in user at the same address, and signed-out visitors there, are unaffected.
    expect((await redeem('bad', { user: 'u2' })).status).toBe(400);
    expect((await redeem('bad')).status).toBe(400);
  });
});

describe('general API limit', () => {
  it('is per session, so one busy student does not use up the classroom\'s budget', async () => {
    updateRateLimitConfig('api', { max: 5 });
    const app = buildApp();
    const ping = (token) => request(app).get('/api/ping').set('X-Forwarded-For', SCHOOL).set('Authorization', `Bearer ${token}`);

    for (let attempt = 0; attempt < 5; attempt += 1) expect((await ping('token-of-student-1')).status).toBe(200);
    expectRateLimited(await ping('token-of-student-1'));
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await ping('token-of-student-2')).status).toBe(200);

    // The cookie form of the same session shares its count.
    const viaCookie = await request(app).get('/api/ping').set('X-Forwarded-For', SCHOOL).set('Cookie', 'better-auth.session_token=token-of-student-1');
    expect(viaCookie.status).toBe(429);
  });

  it('signed-out requests from one address share a larger budget, and inventing tokens does not escape the address ceiling', async () => {
    updateRateLimitConfig('api', { max: 2 });
    const app = buildApp();
    const anonymous = () => request(app).get('/api/ping').set('X-Forwarded-For', HOME);

    for (let attempt = 0; attempt < 10; attempt += 1) expect((await anonymous()).status).toBe(200);
    expectRateLimited(await anonymous());

    // 2 per token, 40 per address in total: fresh made-up tokens run into the ceiling.
    const statuses = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      statuses.push((await request(app).get('/api/ping').set('X-Forwarded-For', HOME).set('Authorization', `Bearer invented-${attempt}`)).status);
    }
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(30);
    expect(statuses.at(-1)).toBe(429);

    // Another address is untouched.
    expect((await request(app).get('/api/ping').set('X-Forwarded-For', SCHOOL)).status).toBe(200);
  });

  it('picks up a limit changed at runtime (admin dashboard) without a restart', async () => {
    const app = buildApp();
    const ping = () => request(app).get('/api/ping').set('X-Forwarded-For', SCHOOL).set('Authorization', 'Bearer live-token');
    expect((await ping()).status).toBe(200);
    updateRateLimitConfig('api', { max: 1 });
    expectRateLimited(await ping());
    updateRateLimitConfig('api', { max: 600 });
    expect((await ping()).status).toBe(200);
  });
});

describe('upload and generation limits', () => {
  it('count only the expensive requests, per user', async () => {
    updateRateLimitConfig('upload', { max: 2 });
    updateRateLimitConfig('generation', { max: 2 });
    const app = buildApp();
    const as = (user) => ({ 'X-Forwarded-For': SCHOOL, Authorization: `Bearer user:${user}` });

    // Listing files and studying are free.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await request(app).get('/api/files').set(as('u1'))).status).toBe(200);
      expect((await request(app).get('/api/quiz/abc').set(as('u1'))).status).toBe(200);
      expect((await request(app).post('/api/quiz/abc/attempts').set(as('u1'))).status).toBe(200);
    }

    expect((await request(app).post('/api/files/upload').set(as('u1'))).status).toBe(200);
    expect((await request(app).post('/api/files/upload').set(as('u1'))).status).toBe(200);
    expectRateLimited(await request(app).post('/api/files/upload').set(as('u1')));
    expect((await request(app).post('/api/quiz/generate').set(as('u1'))).status).toBe(200);
    expect((await request(app).post('/api/quiz/generate').set(as('u1'))).status).toBe(200);
    expectRateLimited(await request(app).post('/api/quiz/generate').set(as('u1')));

    // The student at the next desk has their own allowance.
    expect((await request(app).post('/api/files/upload').set(as('u2'))).status).toBe(200);
    expect((await request(app).post('/api/quiz/generate').set(as('u2'))).status).toBe(200);
  });
});

describe('unblocking someone from the admin dashboard', () => {
  it('clears the counters of an email address, a user id or a client address', async () => {
    const app = buildApp();
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit; attempt += 1) await signIn(app, SCHOOL, 'locked@example.com', 'guess');
    expect((await signIn(app, SCHOOL, 'locked@example.com', PASSWORD)).status).toBe(429);

    const report = await resetKeyAcrossAllLimiters('Locked@Example.com');
    expect(report.find((entry) => entry.limiter === 'signIn:account')).toMatchObject({ reset: true, removed: 1 });
    expect((await signIn(app, SCHOOL, 'locked@example.com', PASSWORD)).status).toBe(200);

    for (let attempt = 0; attempt < getRateLimitConfig('auth').max; attempt += 1) {
      await request(app).post('/api/redeem').set('X-Forwarded-For', SCHOOL).set('Authorization', 'Bearer user:u9').send({ code: 'bad' });
    }
    expect((await request(app).post('/api/redeem').set('Authorization', 'Bearer user:u9').send({ code: 'good' })).status).toBe(429);
    await resetKeyAcrossAllLimiters('u9');
    expect((await request(app).post('/api/redeem').set('Authorization', 'Bearer user:u9').send({ code: 'good' })).status).toBe(200);

    expect((await resetKeyAcrossAllLimiters('nobody-in-particular')).every((entry) => entry.reset === false)).toBe(true);
  });
});
