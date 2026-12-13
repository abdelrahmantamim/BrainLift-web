/**
 * Study routes against a real PostgreSQL database: flashcard sessions, quiz
 * attempts, XP, the blocklist, and generation from notes and files.
 *
 * The routers are the real ones behind the real `requireAuth`. Only the AI
 * provider is replaced; no request leaves the machine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock('../../services/ai/unifiedAIService.js', () => ({ generateAIResponse: (...args) => ai.generate(...args) }));
vi.mock('../../utils/modelConfig.js', () => {
  const model = { provider: 'openai', model_id: 'test-model', model_name: 'test-model' };
  return { getModelConfig: () => ({ chat: model, files: model, testing: model, quiz: model, flashcards: model }) };
});

import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createTestUser } from '../helpers/auth.js';
import { requireAuth } from '../../middleware/auth.middleware.js';
import flashcardsRouter from '../../routes/flashcards.routes.js';
import quizRouter from '../../routes/quiz.routes.js';
import userRouter from '../../routes/user.routes.js';
import statsRouter from '../../routes/stats.routes.js';
import xpRouter from '../../routes/xp.routes.js';
import { completeFlashcardSession } from '../../services/flashcardSession.service.js';
import { recordQuizAttempt } from '../../services/quizAttempt.service.js';
import { XP_AWARDS } from '../../services/activityTracking.service.js';

const NOTES = 'Mitochondria produce ATP through cellular respiration.\n' +
  'The inner membrane is folded into cristae, which increase its surface area.\n' +
  'Glycolysis happens in the cytoplasm and does not need oxygen.';
const CARDS = [
  { q: 'What do mitochondria produce?', a: 'ATP' },
  { q: 'What are cristae?', a: 'Folds of the inner mitochondrial membrane' },
  { q: 'Where does glycolysis happen?', a: 'In the cytoplasm' },
  { q: 'Does glycolysis need oxygen?', a: 'No' },
];
const QUESTIONS = [
  { id: 'q1', question: 'One?', options: ['a', 'b'], correctAnswer: 0 },
  { id: 'q2', question: 'Two?', options: ['a', 'b'], correctAnswer: 1 },
  { id: 'q3', question: 'Three?', options: ['a', 'b'], correctAnswer: 1 },
  { id: 'q4', question: 'Four?', options: ['a', 'b'], correctAnswer: 0 },
];
const ALL_CORRECT = QUESTIONS.map((q) => ({ questionId: q.id, selectedOption: q.correctAnswer, isCorrect: true }));

let db;
let app;

const as = (user) => ({
  get: (url) => request(app).get(url).set(authHeader(user.token)),
  post: (url, body) => request(app).post(url).set(authHeader(user.token)).send(body),
  put: (url, body) => request(app).put(url).set(authHeader(user.token)).send(body),
  patch: (url, body) => request(app).patch(url).set(authHeader(user.token)).send(body),
  delete: (url) => request(app).delete(url).set(authHeader(user.token)),
});

const one = async (text, params) => (await db.pool.query(text, params)).rows[0];
const count = async (text, params) => Number((await one(`SELECT count(*) AS n FROM ${text}`, params)).n);
const totalXp = async (user) => (await one('SELECT total_xp FROM profiles WHERE id = $1', [user.id])).total_xp || 0;

async function seedDeck(user, cards = 3) {
  const deck = await one('INSERT INTO flashcard_decks (user_id, name) VALUES ($1, $2) RETURNING id', [user.id, 'Cell biology']);
  const cardIds = [];
  for (let index = 0; index < cards; index += 1) {
    const card = await one('INSERT INTO flashcards (deck_id, question, answer) VALUES ($1, $2, $3) RETURNING id', [deck.id, `Q${index}`, `A${index}`]);
    cardIds.push(card.id);
  }
  return { deckId: deck.id, cardIds };
}

async function seedQuiz(user, { difficulty = 'hard' } = {}) {
  const quiz = await one(
    'INSERT INTO quizzes (user_id, title, questions, question_count, difficulty) VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id',
    [user.id, 'Cells', JSON.stringify(QUESTIONS), QUESTIONS.length, difficulty],
  );
  return quiz.id;
}

async function seedFile(user, name, chunks = []) {
  const file = await one('INSERT INTO files (user_id, name, type, size) VALUES ($1, $2, $3, $4) RETURNING id', [user.id, name, 'application/pdf', 1000]);
  for (const [index, content] of chunks.entries()) {
    await db.pool.query(
      'INSERT INTO file_chunks (file_id, chunk_index, content, metadata) VALUES ($1, $2, $3, $4::jsonb)',
      [file.id, index, content, JSON.stringify({ type: 'text' })],
    );
  }
  return file.id;
}

/** Reservations of generation quota that were kept (charged) for this user. */
const chargedGenerations = (user) => count("feature_usage_reservations WHERE user_id = $1 AND status <> 'released'", [user.id]);

/** The quota is settled when the response has finished, a moment after the client sees it. */
async function settled(check, expected) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await check() === expected) return expected;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

function aiWritesCards(cards = CARDS, deckName = 'Cellular Respiration') {
  ai.generate.mockImplementation(async ({ jsonMode }) => (jsonMode
    ? { content: JSON.stringify({ flashcards: cards }) }
    : { content: deckName }));
}

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  app = express();
  app.use(express.json());
  app.use('/api/user', requireAuth, userRouter);
  app.use('/api/quiz', requireAuth, quizRouter);
  app.use('/api/flashcards', requireAuth, flashcardsRouter);
  app.use('/api/stats', requireAuth, statsRouter);
  app.use('/api/xp', requireAuth, xpRouter);
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

beforeEach(() => {
  ai.generate.mockReset();
});

describe('flashcard session completion', () => {
  const session = (deck, overrides = {}) => ({
    completionId: crypto.randomUUID(),
    deckId: deck.deckId,
    cardsReviewed: deck.cardIds,
    correctAnswers: deck.cardIds.length,
    startTime: new Date(Date.now() - 120_000).toISOString(),
    endTime: new Date().toISOString(),
    ...overrides,
  });

  it('records a completion once: a repeat changes nothing', async () => {
    const user = await createTestUser(db.pool);
    const deck = await seedDeck(user);
    const body = session(deck);

    const first = await as(user).post('/api/flashcards/session/complete', body);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, session: { deckId: deck.deckId, totalCards: 3, correctAnswers: 3, score: 100 } });
    const xpAfterFirst = await totalXp(user);
    expect(xpAfterFirst).toBeGreaterThan(0);
    expect(first.body.session.pointsEarned).toBe(xpAfterFirst);

    const repeat = await as(user).post('/api/flashcards/session/complete', body);
    expect(repeat.body).toEqual({ success: true, duplicate: true });
    expect(await totalXp(user)).toBe(xpAfterFirst);
    expect(await count("user_study_sessions WHERE user_id = $1 AND session_type = 'flashcard'", [user.id])).toBe(1);
    expect(await count('xp_transactions WHERE user_id = $1', [user.id])).toBe(1);
  });

  it('awards XP once when the same completion arrives many times at once', async () => {
    const [racer, reference] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const [deck, referenceDeck] = [await seedDeck(racer), await seedDeck(reference)];
    const body = session(deck);

    const responses = await Promise.all(Array.from({ length: 8 }, () => as(racer).post('/api/flashcards/session/complete', body)));
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    expect(responses.filter((response) => !response.body.duplicate)).toHaveLength(1);

    // The same session, sent once by another user, is what one completion is worth.
    await as(reference).post('/api/flashcards/session/complete', session(referenceDeck, { startTime: body.startTime, endTime: body.endTime }));
    expect(await totalXp(racer)).toBe(await totalXp(reference));
    expect(await totalXp(racer)).toBeGreaterThan(0);
    expect(await count('user_study_sessions WHERE user_id = $1', [racer.id])).toBe(1);
    expect(await count('xp_transactions WHERE user_id = $1', [racer.id])).toBe(await count('xp_transactions WHERE user_id = $1', [reference.id]));
    const goals = await one('SELECT flashcards_reviewed FROM user_daily_goals WHERE user_id = $1', [racer.id]);
    const referenceGoals = await one('SELECT flashcards_reviewed FROM user_daily_goals WHERE user_id = $1', [reference.id]);
    expect(goals.flashcards_reviewed).toBe(3);
    expect(goals.flashcards_reviewed).toBe(referenceGoals.flashcards_reviewed);
  });

  it('counts the cards that still exist when one was deleted before the completion arrived', async () => {
    const user = await createTestUser(db.pool);
    const deck = await seedDeck(user);
    await db.pool.query('DELETE FROM flashcards WHERE id = $1', [deck.cardIds[0]]);

    const response = await as(user).post('/api/flashcards/session/complete', session(deck));
    expect(response.status).toBe(200);
    expect(response.body.session).toMatchObject({ totalCards: 2, correctAnswers: 2, score: 100 });
  });

  it("refuses another user's deck and cards from another deck", async () => {
    const [owner, other] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const [deck, otherDeck] = [await seedDeck(owner), await seedDeck(other)];

    const unowned = await as(other).post('/api/flashcards/session/complete', session(deck));
    expect(unowned.status).toBe(404);
    const foreignCards = await as(owner).post('/api/flashcards/session/complete', session(deck, { cardsReviewed: otherDeck.cardIds }));
    expect(foreignCards.status).toBe(400);
    expect(foreignCards.body.error.code).toBe('CARDS_NOT_IN_DECK');
    expect(await count('user_study_sessions WHERE user_id IN ($1, $2)', [owner.id, other.id])).toBe(0);
    expect(await totalXp(other)).toBe(0);
  });

  it('is the same operation when the sync engine calls the service directly', async () => {
    const user = await createTestUser(db.pool);
    const deck = await seedDeck(user);
    const input = {
      userId: user.id, completionId: crypto.randomUUID(), deckId: deck.deckId, cardIds: deck.cardIds, correctAnswers: 2,
      startTime: new Date(Date.now() - 60_000).toISOString(), endTime: new Date().toISOString(),
    };
    const results = await Promise.all([completeFlashcardSession(input), completeFlashcardSession(input), completeFlashcardSession(input)]);
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(new Set(results.map((result) => result.session.id)).size).toBe(1);
    expect(await count('user_study_sessions WHERE user_id = $1', [user.id])).toBe(1);
    await expect(completeFlashcardSession({ ...input, completionId: crypto.randomUUID(), deckId: crypto.randomUUID() }))
      .rejects.toMatchObject({ status: 404, code: 'DECK_NOT_FOUND' });
  });
});

describe('quiz attempts', () => {
  const attemptBody = (overrides = {}) => ({
    attemptId: crypto.randomUUID(), score: 100, totalQuestions: 4, answers: ALL_CORRECT, timeSpent: 90, ...overrides,
  });

  it('stores the attempt under the id the device chose and is a no-op when repeated', async () => {
    const user = await createTestUser(db.pool);
    const quizId = await seedQuiz(user);
    const body = attemptBody();

    const first = await as(user).post(`/api/quiz/${quizId}/attempt`, body);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ attemptId: body.attemptId, duplicate: false, score: 100, totalQuestions: 4, correctAnswers: 4 });
    // 4 questions at 100% = 8, plus the perfect-score bonus
    expect(first.body.xpAwarded).toBe(8 + XP_AWARDS.perfect_quiz);
    expect(await totalXp(user)).toBe(first.body.xpAwarded);

    const repeat = await as(user).post(`/api/quiz/${quizId}/attempt`, body);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ attemptId: body.attemptId, duplicate: true });
    expect(await totalXp(user)).toBe(first.body.xpAwarded);

    const stored = await one('SELECT id, user_id, quiz_id, score, total_questions FROM quiz_attempts WHERE quiz_id = $1', [quizId]);
    expect(stored).toMatchObject({ id: body.attemptId, user_id: user.id, quiz_id: quizId, score: 100, total_questions: 4 });
    const activity = await one("SELECT metadata FROM user_study_sessions WHERE user_id = $1 AND session_type = 'quiz'", [user.id]);
    expect(activity.metadata).toMatchObject({ attemptId: body.attemptId, difficulty: 'hard' });
  });

  it('awards XP once when the same attempt arrives many times at once', async () => {
    const user = await createTestUser(db.pool);
    const quizId = await seedQuiz(user);
    const body = attemptBody();

    const responses = await Promise.all(Array.from({ length: 8 }, () => as(user).post(`/api/quiz/${quizId}/attempt`, body)));
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    const recorded = responses.filter((response) => !response.body.duplicate);
    expect(recorded).toHaveLength(1);

    expect(await count('quiz_attempts WHERE quiz_id = $1', [quizId])).toBe(1);
    expect(await count("user_study_sessions WHERE user_id = $1 AND session_type = 'quiz'", [user.id])).toBe(1);
    expect(await count("xp_transactions WHERE user_id = $1 AND source_type = 'quiz' AND source_id = $2", [user.id, body.attemptId])).toBe(1);
    expect(await count("xp_transactions WHERE user_id = $1 AND source_type = 'perfect_quiz'", [user.id])).toBe(1);
    expect(await totalXp(user)).toBe(recorded[0].body.xpAwarded);
    expect((await one('SELECT quiz_completed FROM user_daily_goals WHERE user_id = $1', [user.id])).quiz_completed).toBe(1);
  });

  it('works out the score from the answers, not from what the client claims', async () => {
    const user = await createTestUser(db.pool);
    const quizId = await seedQuiz(user);
    const answers = [
      { questionId: 'q1', selectedOption: 0, isCorrect: true },
      { questionId: 'q2', selectedOption: 0, isCorrect: true },
      { questionId: 'q3', selectedOption: 0, isCorrect: true },
      { questionId: 'q4', selectedOption: 1, isCorrect: true },
    ];
    const response = await as(user).post(`/api/quiz/${quizId}/attempt`, attemptBody({ answers }));
    expect(response.body).toMatchObject({ score: 25, correctAnswers: 1, totalQuestions: 4 });
    expect(await count("xp_transactions WHERE user_id = $1 AND source_type = 'perfect_quiz'", [user.id])).toBe(0);
    expect((await one('SELECT score FROM quiz_attempts WHERE quiz_id = $1', [quizId])).score).toBe(25);
  });

  it("refuses an attempt on another user's quiz, and an attempt id that is already someone else's", async () => {
    const [owner, other] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const [quizId, otherQuizId] = [await seedQuiz(owner), await seedQuiz(other)];

    const unowned = await as(other).post(`/api/quiz/${quizId}/attempt`, attemptBody());
    expect(unowned.status).toBe(404);
    expect(unowned.body.error.code).toBe('QUIZ_NOT_FOUND');
    expect(await count('quiz_attempts WHERE quiz_id = $1', [quizId])).toBe(0);
    expect(await totalXp(other)).toBe(0);

    const body = attemptBody();
    expect((await as(owner).post(`/api/quiz/${quizId}/attempt`, body)).status).toBe(200);
    const reused = await as(other).post(`/api/quiz/${otherQuizId}/attempt`, body);
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('ATTEMPT_ID_CONFLICT');
    expect(await totalXp(other)).toBe(0);
  });

  it('is the same operation when the sync engine calls the service directly', async () => {
    const user = await createTestUser(db.pool);
    const quizId = await seedQuiz(user);
    const input = {
      userId: user.id, attemptId: crypto.randomUUID(), quizId, score: 50, totalQuestions: 4, answers: ALL_CORRECT.slice(0, 2),
      timeSpent: 30, startTime: new Date(Date.now() - 30_000).toISOString(), endTime: new Date().toISOString(),
    };
    const results = await Promise.all([recordQuizAttempt(input), recordQuizAttempt(input), recordQuizAttempt(input)]);
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(results.every((result) => result.attemptId === input.attemptId)).toBe(true);
    expect(await count('quiz_attempts WHERE id = $1', [input.attemptId])).toBe(1);
    expect(await totalXp(user)).toBe(5);
  });
});

describe('XP cannot be self-awarded', () => {
  it('ignores a client amount, awards a claim once, and rejects types the server does not grant', async () => {
    const user = await createTestUser(db.pool);

    const claim = await as(user).post('/api/xp/award', { amount: 1_000_000, reason: 'mine', sourceType: 'daily_login' });
    expect(claim.status).toBe(200);
    expect(claim.body).toMatchObject({ success: true, xpAwarded: XP_AWARDS.daily_login, totalXP: XP_AWARDS.daily_login });

    const again = await as(user).post('/api/xp/award', { amount: 1_000_000, sourceType: 'daily_login', sourceId: 'another-id' });
    expect(again.body).toMatchObject({ success: true, alreadyAwarded: true, xpAwarded: 0 });
    const login = await as(user).post('/api/xp/daily-login', {});
    expect(login.body).toMatchObject({ success: true, alreadyClaimed: true });

    for (const body of [
      { amount: 5000, sourceType: 'achievement', sourceId: 'made-up' },
      { amount: 5000, sourceType: 'admin' },
      { amount: 5000 },
    ]) {
      expect((await as(user).post('/api/xp/award', body)).status).toBe(400);
    }
    for (const sourceType of ['quiz', 'perfect_quiz', 'flashcard', 'chat', 'upload']) {
      const response = await as(user).post('/api/xp/award', { amount: 5000, sourceType, sourceId: crypto.randomUUID() });
      expect(response.body).toMatchObject({ success: true, alreadyAwarded: true, xpAwarded: 0 });
    }
    expect((await as(user).post('/api/xp/award', { sourceType: 'streak_bonus', sourceId: '100', amount: 500 })).status).toBe(409);
    expect((await as(user).post('/api/xp/award', { sourceType: 'daily_quests', amount: 50 })).status).toBe(409);

    expect(await totalXp(user)).toBe(XP_AWARDS.daily_login);
    expect(await count('xp_transactions WHERE user_id = $1', [user.id])).toBe(1);
  });

  it('awards a concurrent burst of the same claim once', async () => {
    const user = await createTestUser(db.pool);
    const responses = await Promise.all(Array.from({ length: 8 }, () => as(user).post('/api/xp/award', { sourceType: 'signup_bonus', amount: 999 })));
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    expect(responses.filter((response) => response.body.xpAwarded > 0)).toHaveLength(1);
    expect(await totalXp(user)).toBe(XP_AWARDS.signup_bonus);
  });

  it.each(['/api/stats/activities', '/api/stats/track-activity'])('%s records nothing for activities the server tracks itself', async (path) => {
    const user = await createTestUser(db.pool);
    for (const sessionType of ['quiz', 'flashcard', 'chat', 'file_upload']) {
      const response = await as(user).post(path, {
        sessionType, activityId: crypto.randomUUID(), contentId: crypto.randomUUID(), contentTitle: 'Invented',
        score: 100, questionsAnswered: 1000, correctAnswers: 1000, pointsEarned: 100000,
      });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, recorded: false, session: { pointsEarned: 0 } });
    }
    expect((await as(user).post(path, { sessionType: 'bonus', activityId: 'x', pointsEarned: 500 })).status).toBe(400);
    expect(await totalXp(user)).toBe(0);
    expect(await count('user_study_sessions WHERE user_id = $1', [user.id])).toBe(0);
    expect(await count('user_recent_activities WHERE user_id = $1', [user.id])).toBe(0);
  });

  it('records studying a file once per activity id, for a file the user owns, at the server\'s amount', async () => {
    const [user, other] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const fileId = await seedFile(user, 'cells.pdf', [NOTES]);
    const body = {
      sessionType: 'file_study', activityId: crypto.randomUUID(), contentId: fileId, contentTitle: 'Invented', pointsEarned: 9999,
      startTime: new Date(Date.now() - 600_000).toISOString(), endTime: new Date().toISOString(),
    };

    const responses = await Promise.all(Array.from({ length: 6 }, () => as(user).post('/api/stats/activities', body)));
    expect(responses.map((response) => response.status)).toEqual(Array(6).fill(200));
    expect(responses.filter((response) => !response.body.duplicate)).toHaveLength(1);
    expect(await count("user_study_sessions WHERE user_id = $1 AND session_type = 'file_study'", [user.id])).toBe(1);
    expect((await one('SELECT content_title FROM user_study_sessions WHERE user_id = $1', [user.id])).content_title).toBe('cells.pdf');
    expect(await totalXp(user)).toBe(XP_AWARDS.file_study);

    // A second session on the same file the same day is recorded but earns nothing more.
    const second = await as(user).post('/api/stats/activities', { ...body, activityId: crypto.randomUUID() });
    expect(second.body).toMatchObject({ recorded: true, duplicate: false, session: { pointsEarned: 0 } });
    expect(await totalXp(user)).toBe(XP_AWARDS.file_study);

    const stolen = await as(other).post('/api/stats/activities', { ...body, activityId: crypto.randomUUID() });
    expect(stolen.status).toBe(404);
    expect(await totalXp(other)).toBe(0);
    const missingId = await as(user).post('/api/stats/activities', { ...body, activityId: undefined });
    expect(missingId.status).toBe(400);
  });
});

describe('blocklist', () => {
  it('adds, lists and removes a blocked user for a free account', async () => {
    const user = await createTestUser(db.pool, { tier: 'free' });
    const friend = await createTestUser(db.pool, { name: 'Blocked Person' });

    expect((await as(user).get('/api/user/blocklist')).body).toEqual({ success: true, blockedUsers: [] });

    const added = await as(user).post('/api/user/blocklist', { userEmail: `  ${friend.email.toUpperCase()} `, reason: 'spam' });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      success: true,
      message: 'User blocked successfully',
      blockedUser: { blockedUserId: friend.id, email: friend.email, name: 'Blocked Person', avatarUrl: null, reason: 'spam' },
    });

    const listed = await as(user).get('/api/user/blocklist');
    expect(listed.status).toBe(200);
    expect(listed.body.blockedUsers).toHaveLength(1);
    const [entry] = listed.body.blockedUsers;
    expect(entry).toMatchObject({
      id: added.body.blockedUser.id, blockedUserId: friend.id, email: friend.email, name: 'Blocked Person', avatarUrl: null, reason: 'spam',
      // what older web builds read
      blocked_user_id: friend.id,
      blocked_user: { id: friend.id, email: friend.email, full_name: 'Blocked Person', avatar_url: null },
    });
    expect(Number.isFinite(Date.parse(entry.blockedAt))).toBe(true);
    expect(entry.blocked_at).toBe(entry.blockedAt);

    const removed = await as(user).delete(`/api/user/blocklist/${friend.id}`);
    expect(removed.body).toEqual({ success: true, message: 'User unblocked successfully' });
    const removedAgain = await as(user).delete(`/api/user/blocklist/${friend.id}`);
    expect(removedAgain.status).toBe(404);
    expect(removedAgain.body).toEqual({ success: false, error: { message: 'That user is not blocked', code: 'BLOCK_NOT_FOUND' } });
    expect((await as(user).get('/api/user/blocklist')).body.blockedUsers).toEqual([]);
  });

  it('answers duplicate, self, unknown and malformed requests with their own errors', async () => {
    const user = await createTestUser(db.pool);
    const friend = await createTestUser(db.pool);

    expect((await as(user).post('/api/user/blocklist', { userEmail: friend.email })).status).toBe(200);
    const duplicate = await as(user).post('/api/user/blocklist', { userEmail: friend.email.toUpperCase() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({ success: false, error: { message: 'User is already blocked', code: 'ALREADY_BLOCKED' } });

    const self = await as(user).post('/api/user/blocklist', { userEmail: user.email });
    expect(self.status).toBe(400);
    expect(self.body.error.code).toBe('CANNOT_BLOCK_SELF');

    const unknown = await as(user).post('/api/user/blocklist', { userEmail: 'nobody-here@example.test' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('USER_NOT_FOUND');

    for (const body of [{}, { userEmail: 'not-an-email' }, { userEmail: 42 }, { userEmail: friend.email, reason: 'x'.repeat(501) }]) {
      const invalid = await as(user).post('/api/user/blocklist', body);
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
    }
    const badId = await as(user).delete('/api/user/blocklist/not-a-uuid');
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('INVALID_USER_ID');

    expect(await count('user_blocklist WHERE user_id = $1', [user.id])).toBe(1);
  });

  it('blocks once when the same request arrives twice at once', async () => {
    const [user, friend] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const responses = await Promise.all(Array.from({ length: 6 }, () => as(user).post('/api/user/blocklist', { userEmail: friend.email })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    expect(await count('user_blocklist WHERE user_id = $1', [user.id])).toBe(1);
  });

  it("keeps each user's list separate and leaves out accounts that were deleted", async () => {
    const [user, other, gone, stays] = await Promise.all([1, 2, 3, 4].map(() => createTestUser(db.pool)));
    await as(user).post('/api/user/blocklist', { userEmail: gone.email });
    await as(user).post('/api/user/blocklist', { userEmail: stays.email });

    expect((await as(other).get('/api/user/blocklist')).body.blockedUsers).toEqual([]);
    expect((await as(other).delete(`/api/user/blocklist/${stays.id}`)).status).toBe(404);

    await db.pool.query('DELETE FROM profiles WHERE id = $1', [gone.id]);
    const listed = await as(user).get('/api/user/blocklist');
    expect(listed.body.blockedUsers.map((entry) => entry.blockedUserId)).toEqual([stays.id]);
  });
});

describe('profile update', () => {
  it('changes the name on both account records and nothing privileged', async () => {
    const user = await createTestUser(db.pool, { tier: 'free' });
    const response = await as(user).put('/api/user/profile', {
      name: 'Renamed Person', studentType: 'college', role: 'admin', subscription_tier: 'pro', total_xp: 99999, email: 'taken@example.test',
    });
    expect(response.status).toBe(200);

    const account = await one('SELECT name, role, email FROM "user" WHERE id = $1', [user.id]);
    expect(account).toEqual({ name: 'Renamed Person', role: 'user', email: user.email });
    const profile = await one('SELECT full_name, student_type, subscription_tier, total_xp, email FROM profiles WHERE id = $1', [user.id]);
    expect(profile).toMatchObject({ full_name: 'Renamed Person', student_type: 'college', subscription_tier: 'free', email: user.email });
    expect(profile.total_xp || 0).toBe(0);
  });

  it('rejects a body that is not a profile', async () => {
    const user = await createTestUser(db.pool);
    const response = await as(user).put('/api/user/profile', { name: { $set: 'x' } });
    expect(response.status).toBe(400);
    expect((await one('SELECT name FROM "user" WHERE id = $1', [user.id])).name).toBe('Test User');
  });
});

describe('generation from pasted notes', () => {
  it('creates and stores a deck from exactly what the web sends', async () => {
    const user = await createTestUser(db.pool);
    aiWritesCards();

    const response = await as(user).post('/api/flashcards/generate', {
      notes: NOTES, numberOfCards: 15, difficulty: 'medium', languagePreference: 'auto-detect-default-english',
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, deckName: 'Cellular Respiration', cardCount: CARDS.length });

    const deck = await one('SELECT user_id, name, file_id, file_name, difficulty FROM flashcard_decks WHERE id = $1', [response.body.deckId]);
    expect(deck).toEqual({ user_id: user.id, name: 'Cellular Respiration', file_id: null, file_name: 'Pasted notes', difficulty: 'medium' });

    // The cards come back in the order they were written, every time.
    const fetched = await as(user).get(`/api/flashcards/decks/${response.body.deckId}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.cards.map((card) => card.question)).toEqual(CARDS.map((card) => card.q));
    const listed = await as(user).get('/api/flashcards/decks');
    expect(listed.body.decks.find((entry) => entry.id === response.body.deckId)).toMatchObject({ name: 'Cellular Respiration', cardCount: CARDS.length, tags: [] });

    const prompt = ai.generate.mock.calls.find(([call]) => call.jsonMode)[0].messages[1].content;
    expect(prompt).toContain(NOTES);
    expect(await settled(() => chargedGenerations(user), 1)).toBe(1);
  });

  it('succeeds for a request titled "Flashcards from notes", and names the deck without a topic or a naming model', async () => {
    const user = await createTestUser(db.pool);
    ai.generate.mockImplementation(async ({ jsonMode }) => {
      if (jsonMode) return { content: JSON.stringify({ flashcards: CARDS }) };
      throw new Error('naming model unavailable');
    });

    const titled = await as(user).post('/api/flashcards/generate', { topic: 'Flashcards from notes', notes: NOTES, numberOfCards: 10 });
    expect(titled.status).toBe(200);
    expect(titled.body.deckName).toBe('Flashcards from notes Study Set');

    const untitled = await as(user).post('/api/flashcards/generate', { content: `# The powerhouse of the cell\n${NOTES}` });
    expect(untitled.status).toBe(200);
    expect(untitled.body.deckName).toBe('The powerhouse of the cell');
    expect(await count('flashcards WHERE deck_id = $1', [untitled.body.deckId])).toBe(CARDS.length);
  });

  it('keeps the order of a manually created deck and returns its name', async () => {
    const user = await createTestUser(db.pool);
    const flashcards = Array.from({ length: 12 }, (_, index) => ({ q: `Question ${index + 1}`, a: `Answer ${index + 1}` }));
    const created = await as(user).post('/api/flashcards/manual', { deckName: 'Chapter 4', flashcards, category: 'science' });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ success: true, deckName: 'Chapter 4', cardCount: 12 });
    const fetched = await as(user).get(`/api/flashcards/decks/${created.body.deckId}`);
    expect(fetched.body.cards.map((card) => card.question)).toEqual(flashcards.map((card) => card.q));
    const listed = await as(user).get('/api/flashcards/decks');
    expect(listed.body.decks[0]).toMatchObject({ id: created.body.deckId, category: 'science' });
  });

  it("generates a quiz from { type: 'notes', content }", async () => {
    const user = await createTestUser(db.pool);
    ai.generate.mockResolvedValue({ content: JSON.stringify({ title: 'Cell energy', questions: QUESTIONS.map(({ id: _id, ...question }) => question) }) });

    const response = await as(user).post('/api/quiz/generate', { type: 'notes', content: NOTES, questionCount: 4, difficulty: 'medium' });
    expect(response.status).toBe(200);
    expect(response.body.title).toBe('Cell energy');
    expect(response.body.questions).toHaveLength(4);
    expect(ai.generate.mock.calls[0][0].messages.map((message) => message.content).join('\n')).toContain(NOTES);

    const rejected = await as(user).post('/api/quiz/generate', { type: 'notes', content: 'short' });
    expect(rejected.status).toBe(400);
  });
});

describe('files whose text cannot be read', () => {
  it('stops flashcard generation with 422, creates nothing and releases the quota', async () => {
    const user = await createTestUser(db.pool);
    const readable = await seedFile(user, 'cells.pdf', [NOTES]);
    const unreadable = await seedFile(user, 'scan of chapter 3.pdf');
    aiWritesCards();

    const response = await as(user).post('/api/flashcards/generate', { fileIds: [readable, unreadable], numberOfCards: 10 });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('FILE_TEXT_UNAVAILABLE');
    expect(response.body.error.files).toEqual(['scan of chapter 3.pdf']);
    expect(response.body.error.message).toMatch(/^We couldn't read any text from "scan of chapter 3\.pdf"\. /);

    expect(ai.generate).not.toHaveBeenCalled();
    expect(await count('flashcard_decks WHERE user_id = $1', [user.id])).toBe(0);
    expect(await settled(() => chargedGenerations(user), 0)).toBe(0);
    expect(await count('feature_usage_reservations WHERE user_id = $1', [user.id])).toBe(1);
  });

  it('stops quiz generation with 422 instead of sending a placeholder to the model', async () => {
    const user = await createTestUser(db.pool);
    const unreadable = await seedFile(user, 'whiteboard photo.png');
    ai.generate.mockResolvedValue({ content: JSON.stringify({ title: 'Should not happen', questions: QUESTIONS }) });

    const response = await as(user).post('/api/quiz/generate', { type: 'files', fileIds: [unreadable], questionCount: 5 });
    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', files: ['whiteboard photo.png'] });
    expect(ai.generate).not.toHaveBeenCalled();
    expect(await settled(() => chargedGenerations(user), 0)).toBe(0);
  });

  it('generates from a readable file, and answers 404 for a file that belongs to someone else', async () => {
    const [user, other] = [await createTestUser(db.pool), await createTestUser(db.pool)];
    const fileId = await seedFile(user, 'cells.pdf', [NOTES]);
    aiWritesCards();

    const own = await as(user).post('/api/flashcards/generate', { fileIds: [fileId], numberOfCards: 4 });
    expect(own.status).toBe(200);
    expect(ai.generate.mock.calls.find(([call]) => call.jsonMode)[0].messages[1].content).toContain('Mitochondria produce ATP');

    ai.generate.mockClear();
    const cards = await as(other).post('/api/flashcards/generate', { fileIds: [fileId] });
    const quiz = await as(other).post('/api/quiz/generate', { type: 'files', fileIds: [fileId] });
    expect([cards.status, quiz.status]).toEqual([404, 404]);
    expect(quiz.body.error.code).toBe('FILE_NOT_FOUND');
    expect(ai.generate).not.toHaveBeenCalled();
    expect(await count('flashcard_decks WHERE user_id = $1', [other.id])).toBe(0);
  });
});
