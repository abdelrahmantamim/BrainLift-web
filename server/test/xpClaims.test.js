import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { callsTo, FakeUnavailable, on, resetSql, sql } from './helpers/fakeSql.js';

vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);
vi.mock('../config/services.config.js', () => ({ getDb: () => ({ from: vi.fn(), rpc: vi.fn() }) }));
vi.mock('../middleware/auth.middleware.js', () => ({ authMiddleware: (_req, _res, next) => next(), requireAuth: (_req, _res, next) => next() }));
vi.mock('../middleware/cache.middleware.js', () => ({
  cacheMiddleware: () => (_req, _res, next) => next(),
  invalidateCache: () => (_req, _res, next) => next(),
  clearDashboardCache: vi.fn(async () => true),
  cacheConfigs: {},
}));

const { default: xpRouter } = await import('../routes/xp.routes.js');
const { default: statsRouter } = await import('../routes/stats.routes.js');
const { XP_AWARDS } = await import('../services/activityTracking.service.js');
const { updateProfileSchema, blockUserSchema } = await import('../schemas/user.schemas.js');

const USER = '00000000-0000-4000-8000-000000000001';
const FILE = '70000000-0000-4000-8000-000000000001';
const AWARD = /award_xp\(/;

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.userId = USER; next(); });
  instance.use('/api/xp', xpRouter);
  instance.use('/api/stats', statsRouter);
  return instance;
}
const award = (body) => request(app()).post('/api/xp/award').send(body);

/** A profile with `total` XP; award_xp() adds once per (source type, source id), as the real function does. */
function profile({ total = 40, streak = 0, questsDone = false } = {}) {
  const state = { total, granted: [] };
  on(/FROM profiles WHERE id = \$1/, () => ({ rows: [{ total_xp: state.total, current_level: 1, level_name: 'Curious Learner' }] }));
  on(AWARD, ([, amount, , sourceType, sourceId]) => {
    const key = `${sourceType}:${sourceId}`;
    if (!state.granted.includes(key)) { state.granted.push(key); state.total += amount; }
    return { rows: [{ new_total_xp: state.total, new_level: 1, new_level_name: 'Curious Learner', level_changed: false }] };
  });
  on(/calculate_user_streak/, () => ({ rows: [{ streak }] }));
  on(/FROM user_daily_goals/, () => ({ rows: questsDone ? [{ is_completed: true }] : [] }));
  return state;
}

beforeEach(() => { resetSql(); });

describe('POST /api/xp/award', () => {
  it('ignores the amount, reason and metadata a client sends', async () => {
    const state = profile();
    const response = await award({ amount: 1000000, reason: 'because', sourceType: 'daily_login', metadata: { admin: true } });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, alreadyAwarded: false, xpAwarded: XP_AWARDS.daily_login, totalXP: 40 + XP_AWARDS.daily_login });
    const [, amount, reason, sourceType, sourceId] = callsTo(AWARD)[0].params;
    expect(amount).toBe(XP_AWARDS.daily_login);
    expect(reason).toBe('Daily login bonus');
    expect(sourceType).toBe('daily_login');
    expect(sourceId).toBe(new Date().toISOString().slice(0, 10));
    expect(state.total).toBe(50);
  });

  it('awards a claim once, whatever source id the client makes up', async () => {
    const state = profile();
    await award({ sourceType: 'daily_login', sourceId: 'one' });
    const again = await award({ sourceType: 'daily_login', sourceId: 'two' });
    expect(again.body).toMatchObject({ success: true, alreadyAwarded: true, xpAwarded: 0, totalXP: 50 });
    expect(state.granted).toHaveLength(1);
  });

  it.each([
    ['an achievement', { sourceType: 'achievement', amount: 5000, sourceId: 'x' }],
    ['an admin grant', { sourceType: 'admin_grant', amount: 5000 }],
    ['an invented type', { sourceType: 'anything', amount: 1 }],
    ['no type', { amount: 50 }],
    ['a type that is not text', { sourceType: ['daily_login'] }],
  ])('rejects %s and awards nothing', async (_name, body) => {
    profile();
    const response = await award(body);
    expect(response.status).toBe(400);
    expect(callsTo(AWARD)).toHaveLength(0);
  });

  it.each(['quiz', 'perfect_quiz', 'flashcard', 'chat', 'upload'])(
    'mints nothing for "%s": the server awards that when it records the activity', async (sourceType) => {
      profile({ total: 75 });
      const response = await award({ sourceType, sourceId: 'attempt-1', amount: 100 });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, alreadyAwarded: true, xpAwarded: 0, totalXP: 75, levelChanged: false });
      expect(callsTo(AWARD)).toHaveLength(0);
      expect((await award({ sourceType, amount: 100 })).status).toBe(400);
    },
  );

  it('grants the daily-quests bonus only when today\'s goals are complete', async () => {
    profile({ questsDone: false });
    const early = await award({ sourceType: 'daily_quests', amount: 50 });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('NOT_ELIGIBLE');
    expect(callsTo(AWARD)).toHaveLength(0);

    resetSql();
    profile({ questsDone: true });
    const done = await award({ sourceType: 'daily_quests', amount: 5000 });
    expect(done.body).toMatchObject({ success: true, xpAwarded: XP_AWARDS.daily_quests });
  });

  it('grants a streak bonus only for a streak the user really has, at the server\'s amount', async () => {
    profile({ streak: 8 });
    const tooSoon = await award({ sourceType: 'streak_bonus', sourceId: '30', amount: 150 });
    expect(tooSoon.status).toBe(409);
    const invented = await award({ sourceType: 'streak_bonus', sourceId: '365', amount: 9999 });
    expect(invented.status).toBe(400);
    const earned = await award({ sourceType: 'streak_bonus', sourceId: 7, amount: 9999 });
    expect(earned.body).toMatchObject({ success: true, xpAwarded: XP_AWARDS.streak_bonus_7 });
    const repeat = await award({ sourceType: 'streak_bonus', sourceId: '7' });
    expect(repeat.body).toMatchObject({ alreadyAwarded: true, xpAwarded: 0 });
  });

  it('grants the welcome bonus once', async () => {
    const state = profile({ total: 0 });
    expect((await award({ sourceType: 'signup_bonus' })).body.xpAwarded).toBe(XP_AWARDS.signup_bonus);
    expect((await award({ sourceType: 'signup_bonus', sourceId: 'again' })).body.xpAwarded).toBe(0);
    expect(state.total).toBe(XP_AWARDS.signup_bonus);
  });

  it('answers 503 with Retry-After when the database is unreachable', async () => {
    on(/FROM profiles/, () => { throw new FakeUnavailable(); });
    const response = await award({ sourceType: 'daily_login' });
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  });
});

describe('POST /api/xp/daily-login', () => {
  it('awards once per day and says so the second time', async () => {
    const state = profile();
    const first = await request(app()).post('/api/xp/daily-login').send({});
    expect(first.body).toMatchObject({ success: true, alreadyClaimed: false, xpAwarded: XP_AWARDS.daily_login, totalXP: 50 });
    const second = await request(app()).post('/api/xp/daily-login').send({});
    expect(second.body).toEqual({ success: true, alreadyClaimed: true, message: 'Daily login XP already claimed today' });
    expect(state.total).toBe(50);
  });
});

describe.each(['/api/stats/activities', '/api/stats/track-activity'])('POST %s', (path) => {
  const report = (body, headers = {}) => request(app()).post(path).set(headers).send(body);
  const study = {
    sessionType: 'file_study', activityId: 'activity-1', contentId: FILE,
    startTime: '2026-09-15T12:00:00.000Z', endTime: '2026-09-15T12:10:00.000Z',
  };
  function library() {
    const state = profile({ total: 0 });
    state.sessions = new Map();
    on(/FROM user_study_sessions\s+WHERE user_id = \$1 AND session_type = \$2/, ([, , activityId]) => ({
      rows: state.sessions.has(activityId) ? [{ id: state.sessions.get(activityId), duration_minutes: 10 }] : [],
    }));
    on(/FROM files WHERE id = \$1 AND user_id = \$2/, ([fileId]) => ({ rows: fileId === FILE ? [{ id: FILE, name: 'cells.pdf' }] : [] }));
    on(/INSERT INTO user_study_sessions/, (params) => {
      const id = `session-${state.sessions.size + 1}`;
      state.sessions.set(JSON.parse(params[7]).activityId, id);
      return { rows: [{ id }] };
    });
    return state;
  }

  it.each(['quiz', 'flashcard', 'chat', 'file_upload'])(
    'acknowledges a "%s" report without recording or rewarding it', async (sessionType) => {
      profile();
      const response = await report({ sessionType, contentId: 'x', contentTitle: 'Fake quiz', score: 100, questionsAnswered: 500, correctAnswers: 500 });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true, recorded: false, duplicate: false, session: { id: null, duration: 0, pointsEarned: 0 } });
      expect(sql.calls).toHaveLength(0);
    },
  );

  it('rejects an activity type the server does not know', async () => {
    profile();
    const response = await report({ sessionType: 'bonus', activityId: 'a', pointsEarned: 500 });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_ACTIVITY_TYPE');
    expect((await report({})).status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('requires an activity id for a reported study session', async () => {
    library();
    const { activityId: _omitted, ...withoutId } = study;
    const response = await report(withoutId);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('ACTIVITY_ID_REQUIRED');
    expect(sql.calls).toHaveLength(0);
  });

  it('records a study session once, with the server\'s XP amount and the file\'s own name', async () => {
    const state = library();
    const first = await report({ ...study, contentTitle: 'Injected title', score: 100, pointsEarned: 9999, metadata: { xp: 9999 } });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ success: true, recorded: true, duplicate: false, session: { id: 'session-1', duration: 10, pointsEarned: XP_AWARDS.file_study } });
    const inserted = callsTo(/INSERT INTO user_study_sessions/)[0].params;
    expect(inserted[3]).toBe('cells.pdf');
    expect(callsTo(AWARD)[0].params[1]).toBe(XP_AWARDS.file_study);

    const replay = await report(study);
    expect(replay.body).toMatchObject({ success: true, recorded: true, duplicate: true, session: { id: 'session-1', pointsEarned: 0 } });
    expect(callsTo(/INSERT INTO user_study_sessions/)).toHaveLength(1);
    expect(state.total).toBe(XP_AWARDS.file_study);
  });

  it('gives XP for a file once a day, however many sessions are reported', async () => {
    const state = library();
    await report(study);
    const second = await report({ ...study, activityId: 'activity-2' });
    expect(second.body).toMatchObject({ recorded: true, duplicate: false, session: { pointsEarned: 0 } });
    expect(state.total).toBe(XP_AWARDS.file_study);
  });

  it('accepts the id as an Idempotency-Key header and caps an implausible duration', async () => {
    library();
    const { activityId: _omitted, ...withoutId } = study;
    const response = await report({ ...withoutId, endTime: '2026-09-17T12:00:00.000Z' }, { 'Idempotency-Key': 'from-header' });
    expect(response.status).toBe(200);
    expect(response.body.session.duration).toBe(240);
  });
});

describe('profile and blocklist input', () => {
  it('keeps only the profile fields a user may change', () => {
    const parsed = updateProfileSchema.parse({
      name: '  Sam  ', studentType: 'college', role: 'admin', is_admin: true, subscription_tier: 'pro', total_xp: 5, email: 'new@example.com', id: 'x',
    });
    expect(parsed).toEqual({ name: 'Sam', studentType: 'college' });
  });

  it.each([
    ['an empty name', { name: '   ' }],
    ['a name that is not text', { name: { first: 'Sam' } }],
    ['an over-long name', { name: 'x'.repeat(101) }],
    ['preferences that are not an object', { preferences: 'dark' }],
    ['oversized preferences', { preferences: { blob: 'x'.repeat(30000) } }],
  ])('rejects %s', (_name, body) => {
    expect(updateProfileSchema.safeParse(body).success).toBe(false);
  });

  it('normalises the email to block and rejects anything that is not one', () => {
    expect(blockUserSchema.parse({ userEmail: '  Friend@Example.COM ', reason: ' spam ' })).toEqual({ userEmail: 'friend@example.com', reason: 'spam' });
    for (const userEmail of [undefined, '', 'not-an-email', 42, ['a@example.com'], "a@example.com' OR '1'='1"]) {
      expect(blockUserSchema.safeParse({ userEmail }).success).toBe(false);
    }
    expect(blockUserSchema.safeParse({ userEmail: 'a@example.com', reason: 'x'.repeat(501) }).success).toBe(false);
  });
});
