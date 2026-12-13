import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// --- Controllable database mock -----------------------------------------
// Each test sets `tableResults` to control what a given table query resolves to,
// and inspects `deleteCalls` / `updateCalls` to prove unauthorized paths do not
// mutate.
let tableResults = {};
const deleteCalls = [];
const updateCalls = [];
// Every query the routes run, with the equality filters it carried: the proof
// that a read or write was scoped to the signed-in user.
const queries = [];

function chainFor(table) {
  const chain = {};
  const record = { table, action: 'select', filters: {} };
  for (const m of ['select', 'order', 'limit', 'gte', 'lte', 'range', 'not']) chain[m] = vi.fn(() => chain);
  chain.eq = vi.fn((column, value) => { record.filters[column] = value; return chain; });
  chain.in = vi.fn((column, values) => { record.filters[column] = values; return chain; });
  chain.insert = vi.fn(() => { record.action = 'insert'; return chain; });
  chain.delete = vi.fn(() => { record.action = 'delete'; deleteCalls.push(table); return chain; });
  chain.update = vi.fn(() => { record.action = 'update'; updateCalls.push(table); return chain; });
  chain.single = vi.fn(() => chain);
  chain.maybeSingle = vi.fn(() => chain);
  chain.then = (resolve) => {
    queries.push(record);
    const result = tableResults[table];
    return resolve((typeof result === 'function' ? result(record) : result) ?? { data: null, error: null });
  };
  return chain;
}
const queriesOn = (table, action) => queries.filter((q) => q.table === table && q.action === action);

const dbMock = { from: vi.fn((t) => chainFor(t)) };

vi.mock('../config/services.config.js', () => ({
  getDb: () => dbMock,
  getOpenAI: () => ({}),
  getGenAI: () => ({}),
  requireAiConfigured: (_req, _res, next) => next(),
  isAiConfigured: () => true,
}));

// Plain-SQL access (services and the blocklist) goes through db/index.js.
vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);

const ai = vi.hoisted(() => ({ generate: vi.fn(), extract: vi.fn() }));
vi.mock('../services/ai/unifiedAIService.js', () => ({ generateAIResponse: (...args) => ai.generate(...args) }));
vi.mock('../utils/unifiedContentExtractor.js', () => ({
  default: { extractFileContent: (...args) => ai.extract(...args), buildAIContext: () => '' },
}));
vi.mock('../middleware/subscriptionLimits.middleware.js', () => ({ checkSubscriptionLimit: () => (_req, _res, next) => next() }));
vi.mock('../middleware/requirePaidWeb.middleware.js', () => ({ requirePaidWeb: (_req, _res, next) => next() }));
vi.mock('../middleware/cache.middleware.js', () => ({
  cacheMiddleware: () => (_req, _res, next) => next(),
  invalidateCache: () => (_req, _res, next) => next(),
  clearDashboardCache: vi.fn(async () => true),
  cacheConfigs: {},
}));

// Auth middleware: inject a fixed user id.
vi.mock('../middleware/auth.middleware.js', () => ({
  authMiddleware: (req, _res, next) => { req.userId = 'owner-1'; next(); },
  requireAuth: (req, _res, next) => { req.userId = 'owner-1'; next(); },
  requireAuthForRefresh: (req, _res, next) => next(),
}));

const { default: chatRouter } = await import('../routes/chat.routes.js');
const { default: flashcardsRouter } = await import('../routes/flashcards.routes.js');
const { default: quizRouter } = await import('../routes/quiz.routes.js');
const { default: userRouter } = await import('../routes/user.routes.js');
const { default: statsRouter } = await import('../routes/stats.routes.js');
const { callsTo, on, resetSql, sql } = await import('./helpers/fakeSql.js');

const SOMEONE_ELSES = '90000000-0000-4000-8000-000000000009';

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.userId = 'owner-1'; next(); });
  a.use('/api/chat', chatRouter);
  a.use('/api/flashcards', flashcardsRouter);
  a.use('/api/quiz', quizRouter);
  a.use('/api/user', userRouter);
  a.use('/api/stats', statsRouter);
  return a;
}

beforeEach(() => {
  tableResults = {};
  deleteCalls.length = 0;
  updateCalls.length = 0;
  queries.length = 0;
  dbMock.from.mockClear();
  resetSql();
  ai.generate.mockReset();
  ai.extract.mockReset();
});

describe('IDOR — chat conversation delete', () => {
  it('returns 404 and does NOT delete messages when the session is not owned', async () => {
    tableResults['study_sessions'] = { data: null, error: null }; // ownership check finds nothing
    const res = await request(app()).delete('/api/chat/conversation/someone-elses-id');
    expect(res.status).toBe(404);
    expect(deleteCalls).not.toContain('chat_conversations');
    expect(deleteCalls).not.toContain('study_sessions');
  });

  it('deletes when the session is owned', async () => {
    tableResults['study_sessions'] = { data: { id: 'conv-1' }, error: null };
    const res = await request(app()).delete('/api/chat/conversation/conv-1');
    expect(res.status).toBe(200);
    expect(deleteCalls).toContain('chat_conversations');
  });
});

describe('IDOR — flashcard review update', () => {
  it('returns 403 and does NOT update when the deck is not owned', async () => {
    tableResults['flashcards'] = { data: { deck_id: 'deck-x' }, error: null };
    tableResults['flashcard_decks'] = { data: null, error: null }; // deck not owned
    const res = await request(app())
      .patch('/api/flashcards/cards/card-1/review')
      .send({ easeFactor: 2.5, interval: 1, repetitions: 0, nextDue: new Date().toISOString() });
    expect(res.status).toBe(403);
    expect(updateCalls).not.toContain('flashcards');
  });

  it('updates when the deck is owned', async () => {
    tableResults['flashcards'] = { data: { deck_id: 'deck-1' }, error: null };
    tableResults['flashcard_decks'] = { data: { id: 'deck-1' }, error: null };
    const res = await request(app())
      .patch('/api/flashcards/cards/card-1/review')
      .send({ easeFactor: 2.5, interval: 1, repetitions: 0, nextDue: new Date().toISOString() });
    expect(res.status).toBe(200);
    expect(updateCalls).toContain('flashcards');
    // The write names the deck that was checked, and the deck write names its owner.
    expect(queriesOn('flashcards', 'update')[0].filters).toEqual({ id: 'card-1', deck_id: 'deck-1' });
    expect(queriesOn('flashcard_decks', 'update')[0].filters).toEqual({ id: 'deck-1', user_id: 'owner-1' });
  });

  it('checks ownership before it says anything about the body', async () => {
    tableResults['flashcards'] = { data: { deck_id: 'deck-x' }, error: null };
    tableResults['flashcard_decks'] = { data: null, error: null };
    const res = await request(app()).patch('/api/flashcards/cards/card-1/review').send({ easeFactor: 'not a number' });
    expect(res.status).toBe(403);
  });

  it.each([
    ['an ease factor below the minimum', { easeFactor: 0.1 }],
    ['an ease factor that is not a number', { easeFactor: '2.5; DROP TABLE flashcards' }],
    ['a negative interval', { interval: -3 }],
    ['an interval of several centuries', { interval: 400000 }],
    ['a fractional repetition count', { repetitions: 1.5 }],
    ['a due date that is not a date', { nextDue: 'soon' }],
    ['a due date in the year 9999', { nextDue: '9999-01-01T00:00:00.000Z' }],
    ['a missing due date', { nextDue: undefined }],
  ])('rejects %s on an owned card and stores nothing', async (_name, change) => {
    tableResults['flashcards'] = { data: { deck_id: 'deck-1' }, error: null };
    tableResults['flashcard_decks'] = { data: { id: 'deck-1' }, error: null };
    const res = await request(app())
      .patch('/api/flashcards/cards/card-1/review')
      .send({ easeFactor: 2.5, interval: 1, repetitions: 0, nextDue: new Date().toISOString(), ...change });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(updateCalls).not.toContain('flashcards');
  });
});

describe('IDOR — flashcard decks', () => {
  it('deleting a deck names its owner on the delete itself, not only on the check before it', async () => {
    tableResults['flashcard_decks'] = { data: { id: 'deck-1' }, error: null };
    const res = await request(app()).delete('/api/flashcards/decks/deck-1');
    expect(res.status).toBe(200);
    expect(queriesOn('flashcard_decks', 'delete')[0].filters).toEqual({ id: 'deck-1', user_id: 'owner-1' });
  });

  it("does not delete another user's deck or its cards", async () => {
    tableResults['flashcard_decks'] = { data: null, error: { code: 'PGRST116' } };
    const res = await request(app()).delete('/api/flashcards/decks/deck-x');
    expect(res.status).toBe(404);
    expect(deleteCalls).toEqual([]);
  });

  it('completing a session looks the deck up for the signed-in user', async () => {
    const res = await request(app()).post('/api/flashcards/session/complete').send({
      completionId: 'c-1', deckId: SOMEONE_ELSES, cardsReviewed: ['20000000-0000-4000-8000-000000000001'], correctAnswers: 1,
      startTime: '2026-09-15T12:00:00.000Z', endTime: '2026-09-15T12:01:00.000Z',
    });
    expect(res.status).toBe(404);
    const [lookup] = callsTo(/FROM flashcard_decks/);
    expect(lookup.params).toEqual([SOMEONE_ELSES, 'owner-1']);
    expect(callsTo(/complete_flashcard_session/)).toHaveLength(0);
  });

  it("does not generate flashcards from another user's file", async () => {
    tableResults['files'] = (query) => ({ data: null, error: { code: 'PGRST116' }, query });
    const res = await request(app()).post('/api/flashcards/generate').send({ fileIds: [SOMEONE_ELSES] });
    expect(res.status).toBe(404);
    expect(queriesOn('files', 'select')[0].filters).toEqual({ id: SOMEONE_ELSES, user_id: 'owner-1' });
    expect(queriesOn('file_chunks', 'select')).toHaveLength(0);
    expect(ai.generate).not.toHaveBeenCalled();
  });
});

describe('IDOR — quizzes', () => {
  it("does not generate a quiz from another user's file", async () => {
    tableResults['files'] = { data: [], error: null };
    const res = await request(app()).post('/api/quiz/generate').send({ type: 'files', fileIds: [SOMEONE_ELSES] });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FILE_NOT_FOUND');
    expect(queriesOn('files', 'select')[0].filters).toEqual({ user_id: 'owner-1', id: [SOMEONE_ELSES] });
    expect(ai.extract).not.toHaveBeenCalled();
    expect(ai.generate).not.toHaveBeenCalled();
  });

  it("does not record an attempt on another user's quiz", async () => {
    const res = await request(app()).post(`/api/quiz/${SOMEONE_ELSES}/attempt`).send({ score: 100, totalQuestions: 1, answers: [] });
    expect(res.status).toBe(404);
    expect(callsTo(/FROM quizzes WHERE id = \$1 AND user_id = \$2/)[0].params).toEqual([SOMEONE_ELSES, 'owner-1']);
    expect(sql.calls.some((call) => /INSERT|award_xp/.test(call.text))).toBe(false);
  });

  it('no longer has an endpoint that returns any quiz by id without an owner check', async () => {
    const res = await request(app()).get(`/api/quiz/debug/${SOMEONE_ELSES}`);
    expect(res.status).toBe(404);
    expect(queries).toHaveLength(0);
  });

  it('reads, updates and deletes a quiz only with the owner in the filter', async () => {
    tableResults['quizzes'] = { data: null, error: { code: 'PGRST116' } };
    expect((await request(app()).get(`/api/quiz/${SOMEONE_ELSES}`)).status).toBe(404);
    expect((await request(app()).patch(`/api/quiz/${SOMEONE_ELSES}`).send({ title: 'Mine now' })).status).toBe(404);
    await request(app()).delete(`/api/quiz/${SOMEONE_ELSES}`);
    expect(queriesOn('quizzes', 'select')[0].filters).toEqual({ id: SOMEONE_ELSES, user_id: 'owner-1' });
    expect(queriesOn('quizzes', 'update')[0].filters).toEqual({ id: SOMEONE_ELSES, user_id: 'owner-1' });
    expect(queriesOn('quizzes', 'delete')[0].filters).toEqual({ id: SOMEONE_ELSES, user_id: 'owner-1' });
  });
});

describe('IDOR — profile, blocklist and activity', () => {
  it('a profile update cannot change role, tier or XP, and writes only the signed-in account', async () => {
    tableResults['profiles'] = { data: { id: 'owner-1', full_name: 'New Name' }, error: null };
    const res = await request(app()).put('/api/user/profile').send({
      name: 'New Name', role: 'admin', subscription_tier: 'pro', total_xp: 999999, id: SOMEONE_ELSES, email: 'someone@example.com',
    });
    expect(res.status).toBe(200);
    const [authUpdate] = callsTo(/UPDATE "user"/);
    expect(authUpdate.text).not.toMatch(/role|email/i);
    expect(authUpdate.params).toEqual(['New Name', 'owner-1']);
    expect(queriesOn('profiles', 'update')[0].filters).toEqual({ id: 'owner-1' });
    const written = dbMock.from.mock.results
      .map((result) => result.value.update.mock.calls[0]?.[0]).filter(Boolean);
    expect(written).toHaveLength(1);
    expect(Object.keys(written[0]).sort()).toEqual(['full_name', 'updated_at']);
  });

  it("removes a block only from the signed-in user's own list", async () => {
    on(/DELETE FROM user_blocklist/, () => ({ rows: [] }));
    const res = await request(app()).delete(`/api/user/blocklist/${SOMEONE_ELSES}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: { message: 'That user is not blocked', code: 'BLOCK_NOT_FOUND' } });
    const [removal] = callsTo(/DELETE FROM user_blocklist/);
    expect(removal.text).toMatch(/user_id = \$1 AND blocked_user_id = \$2/);
    expect(removal.params).toEqual(['owner-1', SOMEONE_ELSES]);
  });

  it('rejects a blocklist id that is not an id', async () => {
    const res = await request(app()).delete('/api/user/blocklist/1%20OR%201=1');
    expect(res.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it("does not record study time against another user's file", async () => {
    on(/FROM files WHERE id = \$1 AND user_id = \$2/, () => ({ rows: [] }));
    const res = await request(app()).post('/api/stats/activities').send({
      sessionType: 'file_study', activityId: 'a-1', contentId: SOMEONE_ELSES,
      startTime: '2026-09-15T12:00:00.000Z', endTime: '2026-09-15T12:10:00.000Z',
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FILE_NOT_FOUND');
    expect(sql.calls.some((call) => /INSERT|award_xp/.test(call.text))).toBe(false);
  });

  it("continue-learning reads the last item's details only if the user owns it", async () => {
    tableResults['user_study_sessions'] = { data: { id: 's1', content_id: SOMEONE_ELSES, content_title: 'Quiz', session_type: 'quiz', start_time: '2026-09-15T12:00:00.000Z' }, error: null };
    tableResults['quizzes'] = { data: null, error: null };
    const res = await request(app()).get('/api/stats/continue-learning');
    expect(res.status).toBe(200);
    expect(queriesOn('quizzes', 'select')[0].filters).toEqual({ id: SOMEONE_ELSES, user_id: 'owner-1' });
  });
});
