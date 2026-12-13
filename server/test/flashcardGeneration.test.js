import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { callsTo, on, resetSql } from './helpers/fakeSql.js';

vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);

// --- Table helper stand-in ------------------------------------------------
// Records every operation (`ops`) and answers it with `respond(op)`.
const ops = [];
let respond = () => ({ data: null, error: null });
function chainFor(table) {
  const op = { table, action: 'select', filters: {}, payload: undefined, orders: [] };
  const chain = {};
  for (const method of ['select', 'limit', 'single', 'maybeSingle']) chain[method] = () => chain;
  chain.order = (column) => { op.orders.push(column); return chain; };
  chain.eq = (column, value) => { op.filters[column] = value; return chain; };
  chain.in = (column, values) => { op.filters[column] = values; return chain; };
  for (const action of ['insert', 'update', 'delete']) {
    chain[action] = (payload) => { op.action = action; op.payload = payload; return chain; };
  }
  chain.then = (resolve, reject) => { ops.push(op); return Promise.resolve(respond(op)).then(resolve, reject); };
  return chain;
}
const opsOn = (table, action) => ops.filter((op) => op.table === table && op.action === action);

const mocks = vi.hoisted(() => ({ generate: vi.fn(), finalize: vi.fn(), release: vi.fn() }));
vi.mock('../config/services.config.js', () => ({ getDb: () => ({ from: (table) => chainFor(table) }), getOpenAI: () => ({}), getGenAI: () => ({}) }));
vi.mock('../utils/modelConfig.js', () => ({ getModelConfig: () => ({ chat: { provider: 'openai', model_id: 'test-model' } }) }));
vi.mock('../services/ai/unifiedAIService.js', () => ({ generateAIResponse: (...args) => mocks.generate(...args) }));
vi.mock('../utils/languageDetection.js', () => ({
  languageMap: { es: { name: 'Spanish' } },
  detectLanguage: async () => ({ code: 'en', name: 'English', confidence: 0.9 }),
  detectLanguageFromChunks: async () => ({ code: 'en', name: 'English', confidence: 0.9 }),
}));
vi.mock('../middleware/auth.middleware.js', () => ({ authMiddleware: (_req, _res, next) => next(), requireAuth: (_req, _res, next) => next() }));
vi.mock('../middleware/cache.middleware.js', () => ({ clearDashboardCache: vi.fn(async () => true) }));
vi.mock('../middleware/subscriptionLimits.middleware.js', () => ({
  checkSubscriptionLimit: () => (req, _res, next) => {
    req.featureUsage = { finalize: mocks.finalize, release: mocks.release };
    next();
  },
}));

const { default: router } = await import('../routes/flashcards.routes.js');
const { titleFromNotes } = await import('../schemas/flashcard.schemas.js');

const OWNER = '00000000-0000-4000-8000-000000000001';
const FILE_1 = '70000000-0000-4000-8000-000000000001';
const FILE_2 = '70000000-0000-4000-8000-000000000002';
const NOTES = 'Mitochondria produce ATP through cellular respiration.\nThe inner membrane is folded into cristae, which increase its surface area.';

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.userId = OWNER; next(); });
  instance.use('/api/flashcards', router);
  return instance;
}
const generate = (body) => request(app()).post('/api/flashcards/generate').send(body);

/** The AI answers the card request with `cards`, then the naming request with `name`. */
function aiReturns(cards, name = 'Cell Biology Basics') {
  mocks.generate.mockImplementation(async ({ jsonMode }) => (jsonMode
    ? { content: JSON.stringify({ flashcards: cards }) }
    : { content: name }));
}
const threeCards = [
  { q: 'What do mitochondria produce?', a: 'ATP' },
  { q: 'What are cristae?', a: 'Folds of the inner mitochondrial membrane' },
  { q: 'Why are cristae folded?', a: 'To increase surface area' },
];
const cardPrompts = () => mocks.generate.mock.calls.map(([call]) => call).filter((call) => call.jsonMode);

beforeEach(() => {
  ops.length = 0;
  respond = () => ({ data: null, error: null });
  resetSql();
  mocks.generate.mockReset();
  mocks.finalize.mockReset().mockResolvedValue(true);
  mocks.release.mockReset().mockResolvedValue(true);
});

describe('POST /api/flashcards/generate from pasted notes', () => {
  it('creates a deck from exactly what the web sends: notes, no topic, no files', async () => {
    aiReturns(threeCards);
    const response = await generate({
      topic: undefined,
      fileIds: undefined,
      notes: NOTES,
      numberOfCards: 15,
      customInstructions: undefined,
      difficulty: 'medium',
      languagePreference: 'auto-detect-default-english',
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, deckName: 'Cell Biology Basics', cardCount: 3 });
    expect(response.body.deckId).toMatch(/^[0-9a-f-]{36}$/);

    const [deckInsert] = opsOn('flashcard_decks', 'insert');
    expect(deckInsert.payload).toMatchObject({ user_id: OWNER, name: 'Cell Biology Basics', file_name: 'Pasted notes', file_id: null, difficulty: 'medium' });
    const [cardInsert] = opsOn('flashcards', 'insert');
    expect(cardInsert.payload.map((card) => card.question)).toEqual(threeCards.map((card) => card.q));
    expect(cardInsert.payload.every((card) => card.deck_id === response.body.deckId)).toBe(true);
  });

  it('gives the model the notes as source material, not as a topic to improvise on', async () => {
    aiReturns(threeCards);
    await generate({ notes: NOTES, numberOfCards: 5 });
    const [call] = cardPrompts();
    const [system, user] = call.messages;
    expect(user.content).toContain(NOTES);
    expect(system.content).toContain('Extract ONLY information that is EXPLICITLY stated in the content');
    expect(system.content).toContain('UP TO 5 flashcards');
    expect(system.content).not.toContain('commonly known facts');
  });

  it('accepts `content` as another name for the notes', async () => {
    aiReturns(threeCards);
    const response = await generate({ content: NOTES, numberOfCards: 10 });
    expect(response.status).toBe(200);
    expect(cardPrompts()[0].messages[1].content).toContain(NOTES);
  });

  it('succeeds for a request titled "Flashcards from notes"', async () => {
    aiReturns(threeCards, '');
    const response = await generate({ topic: 'Flashcards from notes', notes: NOTES, numberOfCards: 15, difficulty: 'medium' });
    expect(response.status).toBe(200);
    // The naming request returned nothing usable, so the default name stands.
    expect(response.body.deckName).toBe('Flashcards from notes Study Set');
    expect(cardPrompts()[0].messages[1].content).toContain('Topic: Flashcards from notes');
    expect(cardPrompts()[0].messages[1].content).toContain(NOTES);
  });

  it('names the deck after the notes when there is no topic and the naming request fails', async () => {
    mocks.generate.mockImplementation(async ({ jsonMode }) => {
      if (jsonMode) return { content: JSON.stringify({ flashcards: threeCards }) };
      throw new Error('naming model unavailable');
    });
    const response = await generate({ notes: `# Photosynthesis in C4 plants\n\n${NOTES}` });
    expect(response.status).toBe(200);
    expect(response.body.deckName).toBe('Photosynthesis in C4 plants');
  });

  it('splits very long notes into several requests and keeps every part', async () => {
    aiReturns(threeCards);
    const long = `${'a'.repeat(50000)}${'b'.repeat(30000)}`;
    mocks.generate.mockImplementation(async ({ jsonMode, messages }) => (jsonMode
      ? { content: JSON.stringify({ flashcards: [{ q: `Question about ${messages[1].content.slice(-3)}?`, a: 'An answer' }] }) }
      : { content: 'Long Notes' }));
    const response = await generate({ notes: long, numberOfCards: 10 });
    expect(response.status).toBe(200);
    expect(cardPrompts()).toHaveLength(2);
    expect(response.body.cardCount).toBe(2);
  });

  it('still generates from a topic alone', async () => {
    aiReturns(threeCards, 'Photosynthesis');
    const response = await generate({ topic: 'Photosynthesis' });
    expect(response.status).toBe(200);
    const [system, user] = cardPrompts()[0].messages;
    expect(system.content).toContain('commonly known facts');
    expect(system.content).toContain('UP TO 15 high-quality flashcards');
    expect(user.content).toContain('Generate comprehensive flashcards about: Photosynthesis');
    expect(opsOn('flashcard_decks', 'insert')[0].payload.file_name).toBe('Photosynthesis');
  });

  it('answers 503 AI_NOT_CONFIGURED on a server without an AI key: nothing is saved and the quota is released', async () => {
    const { AiUnavailableError } = await import('../config/aiAvailability.js');
    mocks.generate.mockRejectedValue(new AiUnavailableError('openai'));

    const response = await generate({ content: NOTES, numberOfCards: 10, difficulty: 'medium', languagePreference: 'auto-detect-default-english' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { message: 'AI features are not configured on this server.', code: 'AI_NOT_CONFIGURED' } });
    expect(opsOn('flashcard_decks', 'insert')).toHaveLength(0);
    expect(opsOn('flashcards', 'insert')).toHaveLength(0);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/flashcards/generate validation', () => {
  it.each([
    ['no source at all', {}, /Choose a file, enter a topic, or paste some notes/],
    ['only blank sources', { topic: '  ', notes: '', fileIds: [] }, /Choose a file, enter a topic, or paste some notes/],
    ['notes that are too short', { notes: 'too short' }, /at least 10 characters/],
    ['notes that are not text', { notes: { text: NOTES } }, /Notes must be text/],
    ['a topic that is not text', { topic: 42 }, /Topic must be text/],
    ['an over-long topic', { topic: 'x'.repeat(501) }, /Topic is too long/],
    ['too many cards', { topic: 'Biology', numberOfCards: 51 }, /at most 50/],
    ['zero cards', { topic: 'Biology', numberOfCards: 0 }, /at least 1/],
    ['a card count that is not a number', { topic: 'Biology', numberOfCards: 'many' }, /must be a number/],
    ['a fractional card count', { topic: 'Biology', numberOfCards: 2.5 }, /whole number/],
    ['a file id that is not an id', { fileIds: ['../../etc/passwd'] }, /not valid/],
    ['an unknown difficulty', { topic: 'Biology', difficulty: 'impossible' }, /difficulty/],
  ])('rejects %s with 400 and never calls the model', async (_name, body, message) => {
    const response = await generate(body);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.message).toMatch(message);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(ops).toHaveLength(0);
  });

  it('accepts a card count sent as digits', async () => {
    aiReturns(threeCards);
    const response = await generate({ topic: 'Biology', numberOfCards: '2' });
    expect(response.status).toBe(200);
    expect(response.body.cardCount).toBe(2);
  });
});

describe('POST /api/flashcards/generate from files', () => {
  const files = { [FILE_1]: 'cells.pdf', [FILE_2]: 'scan.pdf' };
  const text = 'The mitochondrion is the organelle that produces most of the ATP a cell uses for energy.';

  function library({ owner = OWNER, chunks = { [FILE_1]: [text], [FILE_2]: [text] } } = {}) {
    respond = (op) => {
      if (op.table === 'files') {
        const found = op.filters.user_id === owner && files[op.filters.id];
        return found ? { data: { id: op.filters.id, name: found }, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      }
      if (op.table === 'file_chunks' && op.action === 'select') {
        return { data: (chunks[op.filters.file_id] || []).map((content, index) => ({ id: `c${index}`, content, chunk_index: index, metadata: { type: 'text' } })), error: null };
      }
      return { data: null, error: null };
    };
  }

  it('looks the file up for the signed-in user only, and uses its text', async () => {
    library();
    aiReturns(threeCards);
    const response = await generate({ fileIds: [FILE_1], numberOfCards: 5 });
    expect(response.status).toBe(200);
    expect(opsOn('files', 'select')[0].filters).toEqual({ id: FILE_1, user_id: OWNER });
    expect(cardPrompts()[0].messages[1].content).toContain(text);
  });

  it("answers 404 for another user's file: no chunks are read and nothing is generated", async () => {
    library({ owner: '00000000-0000-4000-8000-0000000000ff' });
    const response = await generate({ fileIds: [FILE_1] });
    expect(response.status).toBe(404);
    expect(response.body.error).toEqual({ message: 'File not found', code: 'FILE_NOT_FOUND' });
    expect(opsOn('file_chunks', 'select')).toHaveLength(0);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('stops with 422 naming the file when a selected file has no readable text, and releases the quota', async () => {
    library({ chunks: { [FILE_1]: [text], [FILE_2]: [] } });
    const response = await generate({ fileIds: [FILE_1, FILE_2] });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('FILE_TEXT_UNAVAILABLE');
    expect(response.body.error.files).toEqual(['scan.pdf']);
    expect(response.body.error.message).toMatch(/^We couldn't read any text from "scan\.pdf"\. /);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(opsOn('flashcard_decks', 'insert')).toHaveLength(0);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it('treats a file whose chunks are all blank as unreadable', async () => {
    library({ chunks: { [FILE_1]: ['   ', '\n'] } });
    const response = await generate({ fileId: FILE_1 });
    expect(response.status).toBe(422);
    expect(response.body.error.files).toEqual(['cells.pdf']);
  });
});

describe('card order of a new deck', () => {
  const insertedCards = () => opsOn('flashcards', 'insert')[0].payload;

  it('gives generated cards strictly increasing creation times, without a position while the column is absent', async () => {
    aiReturns(threeCards);
    await generate({ notes: NOTES });
    const cards = insertedCards();
    const times = cards.map((card) => Date.parse(card.created_at));
    expect(times[1] - times[0]).toBe(1);
    expect(times[2] - times[1]).toBe(1);
    expect(cards.every((card) => !('position' in card))).toBe(true);
    expect(callsTo(/information_schema\.columns/)).not.toHaveLength(0);
  });

  it('returns the deck name from /manual and keeps the order the cards were given in', async () => {
    respond = (op) => (op.table === 'flashcard_decks' && op.action === 'insert'
      ? { data: { id: 'deck-9', name: op.payload[0].name }, error: null }
      : { data: null, error: null });
    const response = await request(app()).post('/api/flashcards/manual').send({
      deckName: '  Chapter 4  ',
      flashcards: [{ q: 'First?', a: '1' }, { q: 'Second?', a: '2' }, { q: 'Third?', a: '3' }],
      category: 'science',
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, deckId: 'deck-9', deckName: 'Chapter 4', cardCount: 3 });
    const cards = insertedCards();
    expect(cards.map((card) => card.question)).toEqual(['First?', 'Second?', 'Third?']);
    expect(Date.parse(cards[2].created_at)).toBeGreaterThan(Date.parse(cards[0].created_at));
  });

  it('rejects a manual deck with no cards, too many cards, or a card without an answer', async () => {
    const post = (body) => request(app()).post('/api/flashcards/manual').send(body);
    expect((await post({})).status).toBe(400);
    expect((await post({ deckName: 'Deck', flashcards: [] })).body.error.message).toBe('Deck name and flashcards are required');
    expect((await post({ deckName: 'Deck', flashcards: Array.from({ length: 21 }, () => ({ q: 'Q', a: 'A' })) })).body.error.message)
      .toBe('Maximum 20 flashcards allowed per deck');
    expect((await post({ deckName: 'Deck', flashcards: [{ q: 'Q', a: '' }] })).status).toBe(400);
    expect(ops).toHaveLength(0);
  });

  // Last: once the column has been seen the route keeps using it.
  it('numbers cards 1..n once flashcards.position exists, and reads a deck back in that order', async () => {
    on(/information_schema\.columns/, () => ({ rows: [{ '?column?': 1 }] }));
    aiReturns(threeCards);
    await generate({ notes: NOTES });
    expect(insertedCards().map((card) => card.position)).toEqual([1, 2, 3]);

    ops.length = 0;
    respond = (op) => (op.table === 'flashcard_decks' ? { data: { id: 'deck-1', name: 'Deck' }, error: null } : { data: [], error: null });
    await request(app()).get('/api/flashcards/decks/deck-1');
    expect(opsOn('flashcards', 'select')[0].orders).toEqual(['position', 'created_at']);
  });
});

describe('GET /api/flashcards/decks', () => {
  it('returns each deck with its category and tags', async () => {
    respond = () => ({
      data: [
        { id: 'd1', name: 'Biology', file_id: null, file_name: 'Pasted notes', created_at: '2026-01-01T00:00:00Z', last_reviewed: null, category: 'science', tags: ['cells', 'exam'], flashcards: [{ id: 'c1', next_due: '2000-01-01T00:00:00Z', ease_factor: 2.5 }] },
        { id: 'd2', name: 'Old deck', file_id: null, file_name: null, created_at: '2025-01-01T00:00:00Z', last_reviewed: null, category: null, tags: null, flashcards: [] },
      ],
      error: null,
    });
    const response = await request(app()).get('/api/flashcards/decks');
    expect(response.status).toBe(200);
    expect(response.body.decks[0]).toMatchObject({ id: 'd1', category: 'science', tags: ['cells', 'exam'], cardCount: 1, dueCount: 1 });
    expect(response.body.decks[1]).toMatchObject({ id: 'd2', category: 'general', tags: [] });
    expect(ops[0].filters).toEqual({ user_id: OWNER });
  });
});

describe('titleFromNotes', () => {
  it.each([
    ['# Cell respiration\nGlycolysis happens in the cytoplasm.', 'Cell respiration'],
    ['- The French Revolution began in 1789. It ended in 1799.', 'The French Revolution began in 1789'],
    ['1. Newton\'s laws of motion', 'Newton\'s laws of motion'],
    ['2024 election results by state', '2024 election results by state'],
    ['\n\n   \n**Bold heading**\nbody', 'Bold heading'],
    ['', 'Study Notes'],
    ['ok', 'Study Notes'],
  ])('%j → %j', (notes, title) => {
    expect(titleFromNotes(notes)).toBe(title);
  });

  it('shortens a long first line at a word break', () => {
    const title = titleFromNotes('The mitochondrion is a double membrane bound organelle found in most eukaryotic organisms and it makes ATP');
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/\s…$/);
  });
});
