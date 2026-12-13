import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { callsTo, on, resetSql, sql } from './helpers/fakeSql.js';

vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);

const achievementTables = [];
const db = {
  from: vi.fn((table) => {
    achievementTables.push(table);
    const chain = {};
    for (const method of ['select', 'eq', 'insert', 'single']) chain[method] = vi.fn(() => chain);
    chain.then = (resolve) => resolve({ data: [], error: null });
    return chain;
  }),
  rpc: vi.fn(async () => ({ data: 0, error: null })),
};
vi.mock('../config/services.config.js', () => ({ getDb: () => db, getOpenAI: () => ({}), getGenAI: () => ({}) }));
vi.mock('../middleware/cache.middleware.js', () => ({
  clearDashboardCache: vi.fn(async () => true),
  cacheMiddleware: () => (_req, _res, next) => next(),
  invalidateCache: () => (_req, _res, next) => next(),
  cacheConfigs: {},
}));
vi.mock('../middleware/subscriptionLimits.middleware.js', () => ({ checkSubscriptionLimit: () => (_req, _res, next) => next() }));
vi.mock('../middleware/auth.middleware.js', () => ({ authMiddleware: (_req, _res, next) => next(), requireAuth: (_req, _res, next) => next() }));
vi.mock('../services/ai/unifiedAIService.js', () => ({ generateAIResponse: vi.fn() }));

const { recordQuizAttempt, scoreQuizAttempt } = await import('../services/quizAttempt.service.js');
const { default: quizRouter } = await import('../routes/quiz.routes.js');

const OWNER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const QUIZ = '50000000-0000-4000-8000-000000000001';
const ATTEMPT = '60000000-0000-4000-8000-000000000001';
const SESSION = '30000000-0000-4000-8000-000000000001';

const questions = [
  { id: 'q1', question: 'One?', options: ['a', 'b'], correctAnswer: 0 },
  { id: 'q2', question: 'Two?', options: ['a', 'b'], correctAnswer: 1 },
  { id: 'q3', question: 'Three?', options: ['a', 'b'], correctAnswer: 1 },
  { id: 'q4', question: 'Four?', options: ['a', 'b'], correctAnswer: 0 },
];
const allCorrect = questions.map((q) => ({ questionId: q.id, selectedOption: q.correctAnswer, isCorrect: true }));

const EXISTING = /SELECT user_id, quiz_id FROM quiz_attempts/;
const QUIZ_LOOKUP = /FROM quizzes WHERE id = \$1 AND user_id = \$2/;
const INSERT_ATTEMPT = /INSERT INTO quiz_attempts/;
const INSERT_SESSION = /INSERT INTO user_study_sessions/;
const AWARD = /award_xp\(/;

/** A database holding one quiz owned by OWNER and no attempts; XP awards add to a running total. */
function database({ difficulty = 'hard', total = 0 } = {}) {
  const state = { attempts: new Map(), total, awards: [] };
  on(EXISTING, ([id]) => ({ rows: state.attempts.has(id) ? [state.attempts.get(id)] : [] }));
  on(QUIZ_LOOKUP, ([quizId, userId]) => ({
    rows: quizId === QUIZ && userId === OWNER ? [{ id: QUIZ, title: 'Cells', difficulty, questions }] : [],
  }));
  on(INSERT_ATTEMPT, ([id, quizId, userId]) => {
    if (state.attempts.has(id)) return { rows: [] };
    state.attempts.set(id, { user_id: userId, quiz_id: quizId });
    return { rows: [{ id }] };
  });
  on(INSERT_SESSION, () => ({ rows: [{ id: SESSION }] }));
  on(/SELECT total_xp FROM profiles/, () => ({ rows: [{ total_xp: state.total }] }));
  on(AWARD, ([, amount, , sourceType, sourceId]) => {
    const key = `${sourceType}:${sourceId}`;
    if (!state.awards.includes(key)) { state.awards.push(key); state.total += amount; }
    return { rows: [{ new_total_xp: state.total, new_level: 1, new_level_name: 'Curious Learner', level_changed: false }] };
  });
  return state;
}

const attempt = (overrides = {}) => ({
  userId: OWNER, attemptId: ATTEMPT, quizId: QUIZ, score: 100, totalQuestions: 4, answers: allCorrect,
  timeSpent: 120, startTime: '2026-09-15T12:00:00.000Z', endTime: '2026-09-15T12:02:00.000Z', ...overrides,
});

beforeEach(() => { resetSql(); achievementTables.length = 0; vi.clearAllMocks(); });

describe('scoreQuizAttempt', () => {
  it('scores answers that name their question against the stored quiz', () => {
    const answers = [
      { questionId: 'q1', selectedOption: 0, isCorrect: true },
      { questionId: 'q2', selectedOption: 0, isCorrect: true }, // wrong, whatever the client says
      { questionId: 'q3', selectedOption: 1, isCorrect: false }, // right, whatever the client says
    ];
    const result = scoreQuizAttempt(questions, answers, { score: 100, totalQuestions: 3 });
    expect(result).toMatchObject({ verified: true, score: 50, totalQuestions: 4, correctAnswers: 2 });
    expect(result.answers.map((a) => a.isCorrect)).toEqual([true, false, true]);
  });

  it('counts unanswered questions as wrong and a repeated question once', () => {
    const answers = [{ questionId: 'q1', selectedOption: 0 }, { questionId: 'q1', selectedOption: 0 }];
    expect(scoreQuizAttempt(questions, answers, { score: 100, totalQuestions: 1 })).toMatchObject({ verified: true, score: 25, correctAnswers: 1 });
  });

  it('ignores answers to questions that are no longer in the quiz', () => {
    const answers = [...allCorrect, { questionId: 'deleted-elsewhere', selectedOption: 0, isCorrect: true }];
    expect(scoreQuizAttempt(questions, answers, { score: 100, totalQuestions: 5 })).toMatchObject({ verified: true, score: 100, totalQuestions: 4 });
  });

  it('matches numeric question ids and questions stored without an id by position', () => {
    const stored = [{ id: 1, correctAnswer: 2 }, { correctAnswer: 0 }];
    const answers = [{ questionId: '1', selectedOption: 2 }, { questionId: 2, selectedAnswer: 0 }];
    expect(scoreQuizAttempt(stored, answers, { score: 0, totalQuestions: 2 })).toMatchObject({ verified: true, score: 100 });
  });

  it('scores a plain list of chosen options, one per question', () => {
    expect(scoreQuizAttempt(questions, [0, 1, 0, null], { score: 100, totalQuestions: 4 })).toMatchObject({ verified: true, score: 50, correctAnswers: 2 });
  });

  it('keeps the reported percentage, marked unverified, when the answers cannot be checked', () => {
    expect(scoreQuizAttempt(questions, [], { score: 74.6, totalQuestions: 9 })).toMatchObject({ verified: false, score: 75, totalQuestions: 4, correctAnswers: 3 });
    expect(scoreQuizAttempt(questions, [{ questionId: 'unknown', selectedOption: 0 }], { score: 50, totalQuestions: 4 })).toMatchObject({ verified: false, score: 50 });
    expect(scoreQuizAttempt([], [0, 1], { score: 50, totalQuestions: 2 })).toMatchObject({ verified: false, totalQuestions: 2 });
  });
});

describe('recordQuizAttempt', () => {
  it('stores the attempt under the id the device chose, with the score worked out from the answers', async () => {
    database();
    const lying = attempt({ score: 100, answers: [{ questionId: 'q1', selectedOption: 1, isCorrect: true }] });
    const result = await recordQuizAttempt(lying);
    expect(result).toMatchObject({ duplicate: false, attemptId: ATTEMPT, score: 0, totalQuestions: 4, correctAnswers: 0, scoreVerified: true });
    const [id, quizId, userId, score, total] = callsTo(INSERT_ATTEMPT)[0].params;
    expect([id, quizId, userId, score, total]).toEqual([ATTEMPT, QUIZ, OWNER, 0, 4]);
    expect(callsTo(INSERT_ATTEMPT)[0].text).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
  });

  it("records the quiz's real difficulty and title with the activity", async () => {
    database({ difficulty: 'hard' });
    await recordQuizAttempt(attempt());
    const params = callsTo(INSERT_SESSION)[0].params;
    expect(params[2]).toBe('Cells');
    expect(JSON.parse(params[9])).toMatchObject({ quizId: QUIZ, attemptId: ATTEMPT, difficulty: 'hard', scoreVerified: true });
  });

  it('awards XP for the attempt, plus the perfect-score bonus, keyed on the attempt id', async () => {
    const state = database();
    const result = await recordQuizAttempt(attempt());
    // 4 questions at 100% = 8 points, plus 100 for a perfect score
    expect(result.xpAwarded).toBe(108);
    expect(state.awards).toEqual([`quiz:${ATTEMPT}`, `perfect_quiz:${ATTEMPT}`]);
    expect(callsTo(AWARD).map((call) => call.params[1])).toEqual([8, 100]);
  });

  it('gives no perfect-score bonus for an imperfect attempt', async () => {
    const state = database();
    const result = await recordQuizAttempt(attempt({ answers: allCorrect.slice(0, 2) }));
    expect(result).toMatchObject({ score: 50, xpAwarded: 5 });
    expect(state.awards).toEqual([`quiz:${ATTEMPT}`]);
  });

  it('is a no-op the second time: nothing is written and no XP is added', async () => {
    const state = database();
    await recordQuizAttempt(attempt());
    const writesAfterFirst = sql.calls.filter((call) => /^\s*(INSERT|UPDATE)/.test(call.text)).length;
    const totalAfterFirst = state.total;

    const again = await recordQuizAttempt(attempt());
    expect(again).toEqual({ duplicate: true, attemptId: ATTEMPT });
    expect(sql.calls.filter((call) => /^\s*(INSERT|UPDATE)/.test(call.text))).toHaveLength(writesAfterFirst);
    expect(state.total).toBe(totalAfterFirst);
  });

  it('reports a duplicate when a concurrent request inserted the same attempt first', async () => {
    const state = database();
    // The first look finds nothing; the insert then loses to the other request.
    on(INSERT_ATTEMPT, ([id, quizId, userId]) => { state.attempts.set(id, { user_id: userId, quiz_id: quizId }); return { rows: [] }; });
    const result = await recordQuizAttempt(attempt());
    expect(result).toEqual({ duplicate: true, attemptId: ATTEMPT });
    expect(callsTo(AWARD)).toHaveLength(0);
    expect(callsTo(INSERT_SESSION)).toHaveLength(0);
  });

  it("refuses an attempt on someone else's quiz and writes nothing", async () => {
    database();
    await expect(recordQuizAttempt(attempt({ userId: OTHER }))).rejects.toMatchObject({ name: 'StudyError', status: 404, code: 'QUIZ_NOT_FOUND' });
    expect(callsTo(INSERT_ATTEMPT)).toHaveLength(0);
    expect(callsTo(AWARD)).toHaveLength(0);
  });

  it('refuses an attempt id that already belongs to another user or quiz', async () => {
    const state = database();
    state.attempts.set(ATTEMPT, { user_id: OTHER, quiz_id: QUIZ });
    await expect(recordQuizAttempt(attempt())).rejects.toMatchObject({ status: 409, code: 'ATTEMPT_ID_CONFLICT' });
    expect(callsTo(INSERT_ATTEMPT)).toHaveLength(0);
  });

  it.each([
    ['an attempt id that is not a UUID', { attemptId: 'attempt-1' }],
    ['a score above 100', { score: 101 }],
    ['a score that is not a number', { score: '90' }],
    ['no questions', { totalQuestions: 0 }],
    ['answers that are not a list', { answers: { q1: 0 } }],
    ['a negative time', { timeSpent: -1 }],
    ['an end before the start', { startTime: '2026-09-15T13:00:00.000Z' }],
  ])('rejects %s before touching the database', async (_name, change) => {
    database();
    await expect(recordQuizAttempt(attempt(change))).rejects.toMatchObject({ status: 400, code: 'INVALID_QUIZ_ATTEMPT' });
    expect(sql.calls).toHaveLength(0);
  });

  it('keeps the attempt when the daily-stats refresh fails', async () => {
    database();
    on(/update_user_daily_stats/, () => { throw new Error('stats table is locked'); });
    const result = await recordQuizAttempt(attempt());
    expect(result.duplicate).toBe(false);
    expect(callsTo(/ROLLBACK TO SAVEPOINT quiz_daily_stats/)).toHaveLength(1);
    expect(callsTo(AWARD)).toHaveLength(2);
  });
});

describe('POST /api/quiz/:quizId/attempt', () => {
  function app(userId = OWNER) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.userId = userId; next(); });
    instance.use('/api/quiz', quizRouter);
    return instance;
  }
  const body = { score: 100, totalQuestions: 4, answers: allCorrect, timeSpent: 120 };

  it('accepts a device-chosen attemptId and answers a repeat as a duplicate', async () => {
    database();
    const first = await request(app()).post(`/api/quiz/${QUIZ}/attempt`).send({ ...body, attemptId: ATTEMPT });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ attemptId: ATTEMPT, duplicate: false, score: 100, totalQuestions: 4, correctAnswers: 4, xpAwarded: 108 });
    const second = await request(app()).post(`/api/quiz/${QUIZ}/attempt`).send({ ...body, attemptId: ATTEMPT });
    expect(second.body).toMatchObject({ attemptId: ATTEMPT, duplicate: true });
    expect(callsTo(INSERT_SESSION)).toHaveLength(1);
  });

  it('generates an attempt id for clients that do not send one', async () => {
    database();
    const response = await request(app()).post(`/api/quiz/${QUIZ}/attempt`).send(body);
    expect(response.status).toBe(200);
    expect(response.body.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.body.message).toBe('Quiz results saved successfully');
  });

  it('accepts what the web sent before attempt ids existed: a count as the score', async () => {
    database();
    const answers = allCorrect.slice(0, 3).map((a) => ({ ...a, timeSpent: 4 }));
    const response = await request(app()).post(`/api/quiz/${QUIZ}/attempt`).send({ score: 3, totalQuestions: 3, answers, timeSpent: 12 });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ score: 75, totalQuestions: 4, correctAnswers: 3 });
  });

  it('answers 404 for a quiz that is not the signed-in user\'s', async () => {
    database();
    const response = await request(app(OTHER)).post(`/api/quiz/${QUIZ}/attempt`).send(body);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'Quiz not found', code: 'QUIZ_NOT_FOUND' } });
    expect(callsTo(INSERT_ATTEMPT)).toHaveLength(0);
  });

  it('rejects an attemptId that is not a UUID', async () => {
    database();
    const response = await request(app()).post(`/api/quiz/${QUIZ}/attempt`).send({ ...body, attemptId: 'nope' });
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });
});
