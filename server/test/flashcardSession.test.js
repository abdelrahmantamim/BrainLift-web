import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// --- Database stand-in ---------------------------------------------------
// The session service talks plain SQL. Each test says what a statement
// answers by matching on its text; every statement is recorded in `sql.calls`.
const sql = vi.hoisted(() => ({ calls: [], handlers: [] }));
function on(pattern, handler) { sql.handlers.unshift([pattern, handler]); }
async function runSql(text, params) {
  sql.calls.push({ text, params });
  for (const [pattern, handler] of sql.handlers) {
    if (pattern.test(text)) return handler(params, text);
  }
  return { rows: [], rowCount: 0 };
}
const callsTo = (pattern) => sql.calls.filter((call) => pattern.test(call.text));

const REPLAY = /FROM user_study_sessions/;
const DECK = /FROM flashcard_decks/;
const CARDS = /FROM flashcards WHERE deck_id/;
const COMPLETE = /complete_flashcard_session\(/;

class FakeUnavailable extends Error {
  constructor() { super('unavailable'); this.code = 'SERVICE_UNAVAILABLE'; this.retryable = true; }
}

vi.mock('../db/index.js', () => ({
  query: (text, params) => runSql(text, params),
  withTransaction: (fn) => fn({ query: (text, params) => runSql(text, params) }),
  isTransientDbError: (error) => error instanceof FakeUnavailable,
}));

const deckLookups = [];
const db = {
  from: vi.fn((table) => {
    const chain = {};
    for (const method of ['select', 'eq', 'in', 'single']) chain[method] = vi.fn(() => chain);
    chain.then = (resolve) => resolve(table === 'flashcard_decks' ? (deckLookups.shift() ?? { data: null, error: null }) : { data: null, error: null });
    return chain;
  }),
};
const checkAndUnlockAchievements = vi.fn();
vi.mock('../config/services.config.js', () => ({ getDb: () => db, getOpenAI: () => ({}), getGenAI: () => ({}) }));
vi.mock('../services/activityTracking.service.js', () => ({ default: { checkAndUnlockAchievements } }));
vi.mock('../middleware/cache.middleware.js', () => ({ clearDashboardCache: vi.fn(async () => true) }));
vi.mock('../middleware/subscriptionLimits.middleware.js', () => ({ checkSubscriptionLimit: () => (_req, _res, next) => next() }));
vi.mock('../middleware/auth.middleware.js', () => ({ authMiddleware: (_req, _res, next) => next(), requireAuth: (_req, _res, next) => next() }));
const { default: router } = await import('../routes/flashcards.routes.js');
const { completeFlashcardSession } = await import('../services/flashcardSession.service.js');

const OWNER = '00000000-0000-4000-8000-000000000001';
const DECK_ID = '10000000-0000-4000-8000-000000000001';
const CARD_1 = '20000000-0000-4000-8000-000000000001';
const CARD_2 = '20000000-0000-4000-8000-000000000002';
const SESSION = '30000000-0000-4000-8000-000000000001';

function app(userId = OWNER) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.userId = userId; next(); });
  instance.use('/flashcards', router);
  return instance;
}
const payload = {
  completionId: 'completion-1', deckId: DECK_ID, cardsReviewed: [CARD_1], correctAnswers: 1,
  startTime: '2026-09-15T12:00:00.000Z', endTime: '2026-09-15T12:01:00.000Z', sessionData: { [CARD_1]: 'easy' },
};
const complete = (body = payload, userId = OWNER) => request(app(userId)).post('/flashcards/session/complete').send(body);

/** A deck owned by OWNER that holds `cards`, and a completion function that succeeds. */
function ownedDeck(cards = [CARD_1]) {
  on(DECK, ([, userId]) => ({ rows: userId === OWNER ? [{ id: DECK_ID, name: 'Deck' }] : [] }));
  on(CARDS, ([, ids]) => ({ rows: ids.filter((id) => cards.includes(id)).map((id) => ({ id })) }));
  on(COMPLETE, () => ({ rows: [{ duplicate: false, session_id: SESSION, points_earned: 5 }] }));
}

beforeEach(() => {
  sql.calls.length = 0; sql.handlers.length = 0; deckLookups.length = 0;
  vi.clearAllMocks();
  checkAndUnlockAchievements.mockResolvedValue(undefined);
});

describe('flashcard session lifecycle', () => {
  it('starts without recording completed activity', async () => {
    deckLookups.push({ data: { id: DECK_ID }, error: null });
    const response = await request(app()).post('/flashcards/session/start').send({ deckId: DECK_ID, deckName: 'Deck' });
    expect(response.status).toBe(200);
    expect(callsTo(COMPLETE)).toHaveLength(0);
  });

  it('rejects no-work and unowned completions', async () => {
    ownedDeck();
    const empty = await complete({ ...payload, cardsReviewed: [], correctAnswers: 0 });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe('INVALID_FLASHCARD_COMPLETION');

    const unowned = await complete(payload, '00000000-0000-4000-8000-0000000000ff');
    expect(unowned.status).toBe(404);
    expect(unowned.body.error.code).toBe('DECK_NOT_FOUND');
    // The deck lookup is filtered by the signed-in user.
    expect(callsTo(DECK)[0].text).toMatch(/user_id = \$2/);
    expect(callsTo(COMPLETE)).toHaveLength(0);
  });

  it.each([
    ['more correct answers than cards', { correctAnswers: 2 }],
    ['a negative count', { correctAnswers: -1 }],
    ['an end before the start', { endTime: '2026-09-15T11:00:00.000Z' }],
    ['an unreadable date', { startTime: 'yesterday-ish' }],
    ['an oversized completion id', { completionId: 'x'.repeat(121) }],
    ['card ids that are not text', { cardsReviewed: [42] }],
  ])('rejects %s', async (_name, change) => {
    ownedDeck();
    const response = await complete({ ...payload, ...change });
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(0);
  });

  it('refuses a completion when none of the reviewed cards is in the deck', async () => {
    ownedDeck([]);
    const response = await complete();
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CARDS_NOT_IN_DECK');
    expect(callsTo(COMPLETE)).toHaveLength(0);
  });

  it('counts the cards that still exist when some were deleted on another device', async () => {
    ownedDeck([CARD_1]);
    const response = await complete({ ...payload, cardsReviewed: [CARD_1, CARD_2, 'not-a-card-id'], correctAnswers: 3 });
    expect(response.status).toBe(200);
    expect(response.body.session).toMatchObject({ totalCards: 1, correctAnswers: 1, score: 100 });
    const [, , cardIds, correct] = callsTo(COMPLETE)[0].params;
    expect(cardIds).toEqual([CARD_1]);
    expect(correct).toBe(1);
  });

  it('counts a card reviewed twice in one session once', async () => {
    ownedDeck([CARD_1, CARD_2]);
    const response = await complete({ ...payload, cardsReviewed: [CARD_1, CARD_2, CARD_1], correctAnswers: 2 });
    expect(response.status).toBe(200);
    expect(callsTo(COMPLETE)[0].params[2]).toEqual([CARD_1, CARD_2]);
  });

  it('records one valid completion and answers a retry as a duplicate without recording again', async () => {
    ownedDeck();
    const first = await complete();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, session: { deckId: DECK_ID, totalCards: 1, score: 100, duration: 1, pointsEarned: 5 } });

    on(REPLAY, ([, completionId]) => ({ rows: completionId === 'completion-1' ? [{ id: SESSION }] : [] }));
    const retry = await complete();
    expect(retry.body).toEqual({ success: true, duplicate: true });
    expect(callsTo(COMPLETE)).toHaveLength(1);
    expect(checkAndUnlockAchievements).toHaveBeenCalledTimes(1);
  });

  it('answers a replay as a duplicate even after the deck was deleted', async () => {
    on(REPLAY, () => ({ rows: [{ id: SESSION }] }));
    const response = await complete();
    expect(response.body).toEqual({ success: true, duplicate: true });
    expect(callsTo(DECK)).toHaveLength(0);
  });

  it('reports the duplicate the SQL function finds when two requests race', async () => {
    ownedDeck();
    on(COMPLETE, () => ({ rows: [{ duplicate: true, session_id: SESSION, points_earned: 0 }] }));
    const response = await complete();
    expect(response.body).toEqual({ success: true, duplicate: true });
    expect(checkAndUnlockAchievements).not.toHaveBeenCalled();
  });

  it('accepts a legacy completion without an explicit completion id and derives a stable one', async () => {
    ownedDeck();
    const { completionId: _omitted, ...legacy } = payload;
    expect((await complete(legacy)).status).toBe(200);
    expect((await complete(legacy)).status).toBe(200);
    const [first, second] = callsTo(COMPLETE).map((call) => call.params[6]);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
  });

  it('accepts `cardIds` as the name of the reviewed cards', async () => {
    ownedDeck();
    const { cardsReviewed, ...rest } = payload;
    const response = await complete({ ...rest, cardIds: cardsReviewed });
    expect(response.status).toBe(200);
  });

  it('retries once when a card disappears between the check and the write', async () => {
    ownedDeck([CARD_1, CARD_2]);
    let attempts = 0;
    on(CARDS, ([, ids]) => ({ rows: (attempts === 0 ? ids : [CARD_1]).map((id) => ({ id })) }));
    on(COMPLETE, () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('reviewed cards do not belong to deck'), { code: '22023' });
      return { rows: [{ duplicate: false, session_id: SESSION, points_earned: 5 }] };
    });
    const response = await complete({ ...payload, cardsReviewed: [CARD_1, CARD_2], correctAnswers: 2 });
    expect(response.status).toBe(200);
    expect(response.body.session).toMatchObject({ totalCards: 1, correctAnswers: 1 });
    expect(callsTo(COMPLETE)).toHaveLength(2);
  });

  it('returns retryable 503 after a write failure and accepts the same completion on retry', async () => {
    ownedDeck();
    let attempts = 0;
    on(COMPLETE, () => {
      attempts += 1;
      if (attempts === 1) throw new Error('deadlock detected');
      return { rows: [{ duplicate: false, session_id: SESSION, points_earned: 5 }] };
    });
    const failed = await complete();
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('SESSION_TRACKING_FAILED');
    const retry = await complete();
    expect(retry.status).toBe(200);
    expect(retry.body.success).toBe(true);
    expect(checkAndUnlockAchievements).toHaveBeenCalledTimes(1);
  });

  it('answers 503 with Retry-After, not an auth or not-found error, when the database is unreachable', async () => {
    on(REPLAY, () => { throw new FakeUnavailable(); });
    const response = await complete();
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  });

  it('keeps a committed completion successful when the badge refresh fails', async () => {
    ownedDeck();
    checkAndUnlockAchievements.mockRejectedValueOnce(new Error('badge refresh unavailable'));
    const response = await complete();
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(checkAndUnlockAchievements).toHaveBeenCalledTimes(1);
  });

  it('treats an empty result from the SQL function as a failure and runs no follow-up work', async () => {
    ownedDeck();
    on(COMPLETE, () => ({ rows: [] }));
    const response = await complete();
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('SESSION_TRACKING_FAILED');
    expect(checkAndUnlockAchievements).not.toHaveBeenCalled();
  });
});

describe('completeFlashcardSession (as the sync engine calls it)', () => {
  const input = {
    userId: OWNER, completionId: '40000000-0000-4000-8000-000000000001', deckId: DECK_ID, cardIds: [CARD_1],
    correctAnswers: 1, startTime: payload.startTime, endTime: payload.endTime,
  };

  it('returns { duplicate: false, session } the first time and { duplicate: true } afterwards', async () => {
    ownedDeck();
    const first = await completeFlashcardSession(input);
    expect(first).toMatchObject({ duplicate: false, session: { id: SESSION, deckId: DECK_ID, totalCards: 1, pointsEarned: 5, skippedCards: 0 } });
    on(REPLAY, () => ({ rows: [{ id: SESSION }] }));
    const second = await completeFlashcardSession(input);
    expect(second).toMatchObject({ duplicate: true, session: { id: SESSION } });
  });

  it('throws an error that says whether retrying can help', async () => {
    ownedDeck();
    await expect(completeFlashcardSession({ ...input, deckId: 'not-a-deck' })).rejects.toMatchObject({ name: 'StudyError', status: 404, code: 'DECK_NOT_FOUND' });
    await expect(completeFlashcardSession({ ...input, cardIds: [] })).rejects.toMatchObject({ status: 400, code: 'INVALID_FLASHCARD_COMPLETION' });
    await expect(completeFlashcardSession({ ...input, cardIds: [CARD_2] })).rejects.toMatchObject({ status: 400, code: 'CARDS_NOT_IN_DECK' });
  });
});
