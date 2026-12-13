/**
 * Rate limiting on the real sign-in endpoints, with the default limits.
 *
 * A classroom is forty students behind one network address. They must all be
 * able to sign in — including the ones who mistype — while someone guessing
 * passwords from that same address is still stopped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = 'integration-test-secret-not-used-anywhere-else';
});

vi.mock('../../services/email.service.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => {}),
  sendWelcomeEmail: vi.fn(async () => {}),
}));

import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { getRateLimitConfig, resetRateLimitConfig, updateRateLimitConfig } from '../../config/rateLimitConfig.js';
import { resetAllLimiters } from '../../middleware/rateLimiter.middleware.js';
import { hashPassword } from '../../utils/passwordHash.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createAuthTestApp, createTestUser } from '../helpers/auth.js';

const SCHOOL = '203.0.113.7';
const ELSEWHERE = '198.51.100.24';
const PASSWORD = 'classroom pass 1';

let db;
let app; // behind one trusted proxy, like production
let directApp; // reached directly: X-Forwarded-For is just a header anyone can send
let students;

const signIn = (target, address, email, password) => request(target)
  .post('/api/auth/sign-in/email')
  .set('X-Forwarded-For', address)
  .send({ email, password });

function expectRateLimited(res) {
  expect(res.status).toBe(429);
  expect(res.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
  expect(typeof res.body.error.message).toBe('string');
  const retryAfter = Number(res.headers['retry-after']);
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThan(0);
  expect(res.body.error.retryAfter).toBe(retryAfter);
}

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  app = await createAuthTestApp({ trustProxy: 1 });
  directApp = await createAuthTestApp({ trustProxy: false });

  // Forty students sharing one hash keeps the setup fast; each has their own account.
  const hash = await hashPassword(PASSWORD);
  students = [];
  for (let index = 0; index < 40; index += 1) {
    const student = await createTestUser(db.pool, { email: `student${index}@example.test` });
    await db.pool.query(
      `INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       VALUES (gen_random_uuid()::text, $1, 'credential', $1, $2, NOW(), NOW())`,
      [student.id, hash],
    );
    students.push(student);
  }
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

beforeEach(async () => {
  resetRateLimitConfig('signInAddress');
  await resetAllLimiters();
});

describe('a classroom behind one address', () => {
  it('all forty students sign in, even though each mistypes the password twice first', async () => {
    const outcomes = await Promise.all(students.map(async (student) => {
      const first = await signIn(app, SCHOOL, student.email, 'oops wrong');
      const second = await signIn(app, SCHOOL, student.email, 'still wrong');
      const third = await signIn(app, SCHOOL, student.email, PASSWORD);
      return [first.status, second.status, third.status, third.body.user?.id === student.id];
    }));

    expect(outcomes).toHaveLength(40);
    for (const outcome of outcomes) expect(outcome).toEqual([400, 400, 200, true]);
  }, 120_000);

  it('then keeps using the app: session checks and study requests from that address are not limited', async () => {
    const perStudent = 30; // 1200 requests from one address inside one window
    const statuses = await Promise.all(students.flatMap((student) =>
      Array.from({ length: perStudent }, (unused, index) => (index % 2
        ? request(app).get('/api/auth/get-session').set('X-Forwarded-For', SCHOOL).set(authHeader(student.token))
        : request(app).get('/api/protected/whoami').set('X-Forwarded-For', SCHOOL).set(authHeader(student.token))
      ).then((res) => res.status))));

    expect(statuses).toHaveLength(40 * perStudent);
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
  }, 120_000);

  it('successful sign-ins are never counted, however many', async () => {
    const student = students[0];
    const limit = getRateLimitConfig('signInAccount').max;
    for (let attempt = 0; attempt < limit + 5; attempt += 1) {
      expect((await signIn(app, SCHOOL, student.email, PASSWORD)).status).toBe(200);
    }
  }, 120_000);

  it('signing out and reading the session are not sign-in attempts', async () => {
    const student = students[1];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const res = await request(app).post('/api/auth/sign-out').set('X-Forwarded-For', SCHOOL);
      expect(res.status).toBe(200);
    }
    expect((await signIn(app, SCHOOL, student.email, PASSWORD)).status).toBe(200);
  });
});

describe('guessing passwords is still stopped', () => {
  it('locks one account for one address after the allowed failures, with 429 + Retry-After', async () => {
    const victim = students[2];
    const limit = getRateLimitConfig('signInAccount').max;

    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, SCHOOL, victim.email, `guess ${attempt}`)).status).toBe(400);
    }
    expectRateLimited(await signIn(app, SCHOOL, victim.email, 'one more guess'));
    // Even the right password is refused from that address while the lock lasts…
    expectRateLimited(await signIn(app, SCHOOL, victim.email, PASSWORD));

    // …but everyone else at that address is unaffected,
    expect((await signIn(app, SCHOOL, students[3].email, PASSWORD)).status).toBe(200);
    // and the account's owner can sign in from anywhere else.
    expect((await signIn(app, ELSEWHERE, victim.email, PASSWORD)).status).toBe(200);
  }, 120_000);

  it('letter case and padding of the address do not give extra guesses', async () => {
    const victim = students[4];
    const limit = getRateLimitConfig('signInAccount').max;
    const spellings = [victim.email, victim.email.toUpperCase(), `  ${victim.email} `];

    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, SCHOOL, spellings[attempt % spellings.length], 'bad guess')).status).toBe(400);
    }
    for (const spelling of spellings) expectRateLimited(await signIn(app, SCHOOL, spelling, 'bad guess'));
  }, 120_000);

  it('a correct sign-in forgives the earlier typos of that account', async () => {
    const student = students[5];
    const limit = getRateLimitConfig('signInAccount').max;

    for (let round = 0; round < 3; round += 1) {
      for (let attempt = 0; attempt < limit - 1; attempt += 1) {
        expect((await signIn(app, SCHOOL, student.email, 'typo')).status).toBe(400);
      }
      expect((await signIn(app, SCHOOL, student.email, PASSWORD)).status).toBe(200);
    }
  }, 120_000);

  it('spraying many accounts from one address hits the per-address limit', async () => {
    // The default is sized for a whole school; a smaller one keeps this test short.
    updateRateLimitConfig('signInAddress', { max: 25 });
    const limit = getRateLimitConfig('signInAddress').max;
    // Unknown addresses fail fast, so this stays quick.
    const statuses = [];
    for (let attempt = 0; attempt < limit + 3; attempt += 1) {
      statuses.push((await signIn(app, ELSEWHERE, `nobody${attempt}@example.test`, 'guess')).status);
    }
    expect(statuses.slice(0, limit).every((status) => status === 400)).toBe(true);
    expect(statuses.slice(limit)).toEqual([429, 429, 429]);

    // A different address is not affected.
    expect((await signIn(app, SCHOOL, students[6].email, PASSWORD)).status).toBe(200);
  }, 120_000);

  it('an invented X-Forwarded-For does not reset the count when no proxy is trusted', async () => {
    const victim = students[7];
    const limit = getRateLimitConfig('signInAccount').max;

    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(directApp, `10.0.0.${attempt + 1}`, victim.email, 'guess')).status).toBe(400);
    }
    expectRateLimited(await signIn(directApp, '10.9.9.9', victim.email, 'guess'));
  }, 120_000);

  it('behind one proxy, only the address the proxy saw counts, not what the client prepended', async () => {
    const victim = students[8];
    const limit = getRateLimitConfig('signInAccount').max;

    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect((await signIn(app, `10.0.0.${attempt + 1}, ${SCHOOL}`, victim.email, 'guess')).status).toBe(400);
    }
    expectRateLimited(await signIn(app, `10.9.9.9, ${SCHOOL}`, victim.email, 'guess'));
  }, 120_000);

  it('validation errors are not counted as failed sign-ins', async () => {
    const student = students[9];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await request(app).post('/api/auth/sign-in/email').set('X-Forwarded-For', SCHOOL).send({ email: student.email });
      expect(res.status).toBe(400);
    }
    expect((await signIn(app, SCHOOL, student.email, PASSWORD)).status).toBe(200);
  });
});

describe('other credential endpoints', () => {
  it('limits reset emails per address+email, with the standard 429', async () => {
    const student = students[10];
    const limit = getRateLimitConfig('passwordResetRequest').max;
    const ask = (email) => request(app).post('/api/auth/forget-password').set('X-Forwarded-For', SCHOOL).send({ email });

    for (let attempt = 0; attempt < limit; attempt += 1) expect((await ask(student.email)).status).toBe(200);
    expectRateLimited(await ask(student.email));
    // Another student at the same address can still ask for theirs.
    expect((await ask(students[11].email)).status).toBe(200);
  });

  it('limits wrong current-password attempts per user, not per address', async () => {
    const [first, second] = [students[12], students[13]];
    const limit = getRateLimitConfig('auth').max;
    const attempt = (student, currentPassword) => request(app).post('/api/auth/change-password')
      .set('X-Forwarded-For', SCHOOL).set(authHeader(student.token))
      .send({ currentPassword, newPassword: 'a brand new pass 2' });

    for (let count = 0; count < limit; count += 1) expect((await attempt(first, 'wrong guess')).status).toBe(400);
    expectRateLimited(await attempt(first, 'wrong guess'));
    expect((await attempt(second, PASSWORD)).status).toBe(200);
  }, 120_000);
});
