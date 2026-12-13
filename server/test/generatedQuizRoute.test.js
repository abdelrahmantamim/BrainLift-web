import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
  finalize: vi.fn(),
  release: vi.fn(),
  from: vi.fn(),
  extract: vi.fn(),
}));

vi.mock('../config/services.config.js', () => ({ getDb: () => ({ from: mocks.from }) }));
vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);
vi.mock('../utils/modelConfig.js', () => ({ getModelConfig: () => ({ quiz: { provider: 'openai', model_name: 'test-model' } }) }));
vi.mock('../services/ai/unifiedAIService.js', () => ({ generateAIResponse: (...args) => mocks.generate(...args) }));
vi.mock('../utils/unifiedContentExtractor.js', () => ({
  default: {
    extractFileContent: (...args) => mocks.extract(...args),
    buildAIContext: (extracted) => `=== MAIN CONTENT ===\n${extracted.extractedData.text}`,
  },
}));
vi.mock('../middleware/auth.middleware.js', () => ({ authMiddleware: (_req, _res, next) => next(), requireAuth: (_req, _res, next) => next() }));
vi.mock('../middleware/subscriptionLimits.middleware.js', () => ({
  checkSubscriptionLimit: () => (req, _res, next) => {
    req.featureUsage = { finalize: mocks.finalize, release: mocks.release };
    next();
  },
}));

const { default: quizRouter } = await import('../routes/quiz.routes.js');

const USER = '00000000-0000-4000-8000-000000000001';
const FILE_1 = '70000000-0000-4000-8000-000000000001';
const FILE_2 = '70000000-0000-4000-8000-000000000002';
const NOTES = 'Mitochondria produce ATP through cellular respiration. The inner membrane is folded into cristae.';
const VALID_QUIZ = '{"title":"Cell energy","questions":[{"question":"What do mitochondria produce?","options":["ATP","DNA"],"correctAnswer":0,"explanation":"ATP"}]}';

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.userId = USER; next(); });
  instance.use('/api/quiz', quizRouter);
  return instance;
}
const generate = (body) => request(app()).post('/api/quiz/generate').send(body);
const promptSent = () => mocks.generate.mock.calls[0][0].messages.map((message) => message.content).join('\n');

/** The user's file library: `owned` maps file id → name. Records the filters of each lookup. */
const fileLookups = [];
function library(owned) {
  mocks.from.mockImplementation((table) => {
    const lookup = { table, filters: {} };
    const chain = {};
    chain.select = () => chain;
    chain.eq = (column, value) => { lookup.filters[column] = value; return chain; };
    chain.in = (column, values) => { lookup.filters[column] = values; return chain; };
    chain.then = (resolve) => {
      fileLookups.push(lookup);
      const ids = lookup.filters.id || [];
      const rows = lookup.filters.user_id === USER ? ids.filter((id) => owned[id]).map((id) => ({ id, name: owned[id] })) : [];
      return resolve({ data: rows, error: null });
    };
    return chain;
  });
}
const extracted = (fileName, text) => ({ fileId: 'x', fileName, chunks: [{ type: 'text', text }], extractedData: { text, language: 'unknown', tables: [], exercises: [] } });

beforeEach(() => {
  mocks.generate.mockReset();
  mocks.finalize.mockReset().mockResolvedValue(true);
  mocks.release.mockReset().mockResolvedValue(true);
  mocks.from.mockReset();
  mocks.extract.mockReset();
  fileLookups.length = 0;
});

describe('POST /api/quiz/generate provider validation', () => {
  it('returns 502, performs no persistence and releases quota for an invalid answer index', async () => {
    mocks.generate.mockResolvedValue({ content: '{"title":"Bad","questions":[{"question":"Q?","options":["A","B"],"correctAnswer":7}]}' });

    const response = await request(app()).post('/api/quiz/generate').send({
      type: 'topic',
      topic: 'Biology',
      questionCount: 1,
      difficulty: 'easy',
      detectedLanguage: { code: 'en', name: 'English' },
    });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: { message: 'We could not create a valid quiz. Please try again.', code: 'QUIZ_GENERATION_INVALID' } });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it('answers 503 AI_NOT_CONFIGURED on a server without an AI key, and releases quota', async () => {
    const { AiUnavailableError } = await import('../config/aiAvailability.js');
    mocks.generate.mockRejectedValue(new AiUnavailableError('openai'));

    const response = await generate({ type: 'notes', content: NOTES, questionCount: 5, difficulty: 'medium', languagePreference: 'auto-detect-default-english' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { message: 'AI features are not configured on this server.', code: 'AI_NOT_CONFIGURED' } });
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });
});

describe('POST /api/quiz/generate from pasted notes', () => {
  it("accepts { type: 'notes', content } and builds the prompt from the notes", async () => {
    mocks.generate.mockResolvedValue({ content: VALID_QUIZ });
    const response = await generate({ type: 'notes', content: NOTES, questionCount: 5, difficulty: 'medium' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ title: 'Cell energy', difficulty: 'medium' });
    expect(response.body.questions).toHaveLength(1);
    const prompt = promptSent();
    expect(prompt).toContain(`=== NOTES ===\n${NOTES}\n=== END OF NOTES ===`);
    expect(prompt).toContain('based ONLY on the following study notes');
    expect(prompt).toContain('Generate 5 multiple choice questions');
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
  });

  it('accepts `notes` as another name for the text, with or without a type', async () => {
    mocks.generate.mockResolvedValue({ content: VALID_QUIZ });
    expect((await generate({ type: 'notes', notes: NOTES })).status).toBe(200);
    expect((await generate({ notes: NOTES })).status).toBe(200);
    expect(mocks.generate.mock.calls.every(([call]) => call.messages[1].content.includes(NOTES))).toBe(true);
  });

  it('uses a topic sent with the notes as the subject line', async () => {
    mocks.generate.mockResolvedValue({ content: VALID_QUIZ });
    const response = await generate({ type: 'notes', topic: 'Cell biology', content: NOTES, detectedLanguage: { code: 'en', name: 'English' } });
    expect(response.status).toBe(200);
    expect(promptSent()).toContain('Topic: Cell biology');
  });

  it('names the quiz after the notes when the model returns no title', async () => {
    mocks.generate.mockResolvedValue({ content: '{"questions":[{"question":"Q?","options":["A","B"],"correctAnswer":0}]}' });
    const response = await generate({ type: 'notes', content: `# Krebs cycle\n${NOTES}` });
    expect(response.body.title).toBe('Quiz on Krebs cycle');
  });

  it.each([
    ['notes without text', { type: 'notes' }],
    ['notes that are too short', { type: 'notes', content: 'tiny' }],
    ['a topic quiz without a topic', { type: 'topic' }],
    ['a file quiz without files', { type: 'files', fileIds: [] }],
    ['no source at all', { questionCount: 5 }],
    ['an unknown type', { type: 'url', content: NOTES }],
  ])('rejects %s with 400 before reserving anything', async (_name, body) => {
    const response = await generate(body);
    expect(response.status).toBe(400);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('keeps topic quizzes working, with `content` as extra context', async () => {
    mocks.generate.mockResolvedValue({ content: VALID_QUIZ });
    const response = await generate({ type: 'topic', topic: 'Biology', content: 'Focus on chapter 3', detectedLanguage: { code: 'en', name: 'English' } });
    expect(response.status).toBe(200);
    expect(promptSent()).toContain('Topic: Biology\nAdditional context: Focus on chapter 3');
    expect(promptSent()).not.toContain('=== NOTES ===');
  });
});

describe('POST /api/quiz/generate from files', () => {
  it("uses the text of the signed-in user's files", async () => {
    library({ [FILE_1]: 'cells.pdf' });
    mocks.extract.mockResolvedValue(extracted('cells.pdf', NOTES));
    mocks.generate.mockResolvedValue({ content: VALID_QUIZ });

    const response = await generate({ type: 'files', fileIds: [FILE_1] });
    expect(response.status).toBe(200);
    expect(fileLookups[0]).toEqual({ table: 'files', filters: { user_id: USER, id: [FILE_1] } });
    expect(mocks.extract).toHaveBeenCalledWith(FILE_1, USER, expect.any(Object));
    expect(promptSent()).toContain(NOTES);
  });

  it("answers 404 for a file that is not the user's: nothing is extracted or generated", async () => {
    library({ [FILE_1]: 'cells.pdf' });
    const response = await generate({ type: 'files', fileIds: [FILE_1, FILE_2] });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'File not found', code: 'FILE_NOT_FOUND' } });
    expect(mocks.extract).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for a file id that is not an id at all', async () => {
    library({});
    const response = await generate({ type: 'files', fileIds: ["' OR 1=1 --"] });
    expect(response.status).toBe(404);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  const unreadable = [
    ['the extractor reports FILE_TEXT_UNAVAILABLE', () => { throw Object.assign(new Error('no text'), { code: 'FILE_TEXT_UNAVAILABLE' }); }],
    ['the extractor throws because the file has no chunks', () => { throw new Error('No chunks found for file. File may not be properly processed.'); }],
    ['the extractor returns nothing', () => null],
    ['the extractor returns empty text', () => extracted('scan.pdf', '   ')],
    ['the extractor returns its "pending processing" notice', () => ({
      fileId: FILE_2, fileName: 'scan.pdf', content: [], chunks: [],
      extractedData: { text: 'File "scan.pdf" is pending processing. Please wait for processing to complete or trigger reprocessing.', language: 'unknown' },
    })],
  ];
  it.each(unreadable)('stops with 422 when %s', async (_name, behaviour) => {
    library({ [FILE_1]: 'cells.pdf', [FILE_2]: 'scan.pdf' });
    mocks.extract.mockImplementation(async (fileId) => (fileId === FILE_2 ? behaviour() : extracted('cells.pdf', NOTES)));

    const response = await generate({ type: 'files', fileIds: [FILE_1, FILE_2] });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('FILE_TEXT_UNAVAILABLE');
    expect(response.body.error.files).toEqual(['scan.pdf']);
    expect(response.body.error.message).toMatch(/^We couldn't read any text from "scan\.pdf"\. /);
    // Nothing reaches the model, so no placeholder can end up in a quiz.
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it('names every unreadable file', async () => {
    library({ [FILE_1]: 'a.pptx', [FILE_2]: 'b.png' });
    mocks.extract.mockRejectedValue(new Error('No chunks found'));
    const response = await generate({ type: 'files', fileIds: [FILE_1, FILE_2] });
    expect(response.status).toBe(422);
    expect(response.body.error.files.sort()).toEqual(['a.pptx', 'b.png']);
    expect(response.body.error.message).toMatch(/"[ab]\.\w+" and "[ab]\.\w+"/);
  });
});

describe('removed and tightened quiz routes', () => {
  it('no longer serves the debug endpoints', async () => {
    // /debug/<id> matches no route at all; /list-no-cache is now read as a
    // quiz id by GET /:quizId, which is filtered by owner.
    mocks.from.mockImplementation(() => {
      const chain = {};
      const filters = {};
      chain.select = () => chain;
      chain.eq = (column, value) => { filters[column] = value; return chain; };
      chain.single = () => chain;
      chain.then = (resolve) => { fileLookups.push({ filters }); return resolve({ data: null, error: { code: 'PGRST116' } }); };
      return chain;
    });
    const debug = await request(app()).get(`/api/quiz/debug/${FILE_1}`);
    expect(debug.status).toBe(404);
    expect(fileLookups).toHaveLength(0);
    const list = await request(app()).get('/api/quiz/list-no-cache');
    expect(list.status).toBe(404);
    expect(fileLookups).toHaveLength(1);
    expect(fileLookups[0].filters).toEqual({ id: 'list-no-cache', user_id: USER });
  });

  it.each([
    ['an empty body', {}],
    ['only unknown fields', { user_id: 'someone-else', is_public: true }],
    ['an empty title', { title: '   ' }],
    ['a title that is not text', { title: { $ne: null } }],
    ['an unknown difficulty', { difficulty: 'extreme' }],
    ['tags that are not a list of text', { tags: 'one,two' }],
    ['too many tags', { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
  ])('PATCH rejects %s', async (_name, body) => {
    const response = await request(app()).patch(`/api/quiz/${FILE_1}`).send(body);
    expect(response.status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('PATCH updates only the listed fields of a quiz the user owns', async () => {
    const updates = [];
    mocks.from.mockImplementation(() => {
      const op = { filters: {} };
      const chain = {};
      chain.update = (payload) => { op.payload = payload; return chain; };
      chain.select = () => chain;
      chain.single = () => chain;
      chain.eq = (column, value) => { op.filters[column] = value; return chain; };
      chain.then = (resolve) => { updates.push(op); return resolve({ data: { id: FILE_1, ...op.payload }, error: null }); };
      return chain;
    });
    const response = await request(app()).patch(`/api/quiz/${FILE_1}`).send({ title: ' Renamed ', tags: ['a'], user_id: 'someone-else', questions: [] });
    expect(response.status).toBe(200);
    expect(updates[0]).toEqual({ filters: { id: FILE_1, user_id: USER }, payload: { title: 'Renamed', tags: ['a'] } });
  });

  it("PATCH answers 404 when the quiz is not the user's", async () => {
    mocks.from.mockImplementation(() => {
      const chain = {};
      for (const method of ['update', 'select', 'single', 'eq']) chain[method] = () => chain;
      chain.then = (resolve) => resolve({ data: null, error: { code: 'PGRST116', message: 'no rows' } });
      return chain;
    });
    const response = await request(app()).patch(`/api/quiz/${FILE_1}`).send({ title: 'Mine now' });
    expect(response.status).toBe(404);
  });
});
