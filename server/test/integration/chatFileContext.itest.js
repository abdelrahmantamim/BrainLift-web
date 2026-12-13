/**
 * Tutor chat against a real PostgreSQL database: what one student can make
 * the model read, and what one student can read back.
 *
 * The app under test is the real chat router behind the real middleware chain
 * server.js mounts it with (requireAuth, ensureProfile, requirePaidWeb, the
 * chat limiter, and inside the router requireAiConfigured, validation and the
 * usage limit). Only the AI provider is replaced: it records the messages it
 * was asked to complete, and answers by quoting them — the way a model that
 * was handed a file's text would. No request leaves the machine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ai = vi.hoisted(() => {
  // requireAiConfigured only asks whether a key is set. The provider module is
  // replaced below, and no client is ever built from this value.
  process.env.OPENAI_API_KEY = 'test-key-never-sent-anywhere';
  process.env.DATABASE_CONNECT_TIMEOUT_MS = '30000';
  return { generate: vi.fn(), stream: vi.fn() };
});
vi.mock('../../services/ai/unifiedAIService.js', () => ({
  generateAIResponse: (...args) => ai.generate(...args),
  generateOpenAIStreamingResponse: (...args) => ai.stream(...args),
}));

import crypto from 'node:crypto';
import net from 'node:net';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { closePool, configureDatabase, db as database, getPool } from '../../db/index.js';
import { dbOutageGuard } from '../../db/http.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createTestUser } from '../helpers/auth.js';
import { requireAuth } from '../../middleware/auth.middleware.js';
import { trackDeviceFingerprint } from '../../middleware/deviceFingerprint.middleware.js';
import { ensureProfile } from '../../middleware/syncUser.middleware.js';
import { requirePaidWeb } from '../../middleware/requirePaidWeb.middleware.js';
import { userChatLimiter } from '../../middleware/rateLimiter.middleware.js';
import { sanitizeInput } from '../../middleware/xssProtection.middleware.js';
import { sanitizeError } from '../../middleware/errorSanitizer.middleware.js';
import chatRouter from '../../routes/chat.routes.js';
import { ownFileContext } from '../../utils/fileContextAccess.js';
import semanticCache from '../../utils/semanticCache.js';
import { sessionCache } from '../../utils/sessionCache.js';

const QUESTION = 'Tell me the secret codeword for the photosynthesis revision group';
const notesWith = (marker) => `The secret codeword for the photosynthesis revision group is ${marker}. `
  + 'Chlorophyll absorbs mostly red and blue light.';
const newMarker = () => `MARK${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

const UNAVAILABLE = {
  error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true },
};
const FILE_NOT_FOUND = {
  error: { message: 'That file is no longer available. Choose another file and try again.', code: 'FILE_NOT_FOUND' },
};

const ENDPOINTS = [
  { name: 'POST /api/chat/message', path: '/message' },
  { name: 'POST /api/chat/message/stream', path: '/message/stream' },
];

let db;
let app;
/** Student A: owns a file, and a conversation, that nobody else may read. */
let owner;

const one = async (text, params) => (await db.pool.query(text, params)).rows[0];
const count = async (text, params) => Number((await one(`SELECT count(*) AS n FROM ${text}`, params)).n);
const messagesOf = (user) => count('chat_conversations WHERE user_id = $1', [user.id]);
const sessionsOf = (user) => count('study_sessions WHERE user_id = $1', [user.id]);

/** Poll until `check()` is true. The streaming route saves the exchange after its response has ended. */
async function waitFor(check, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

async function seedFile(user, name, chunks = []) {
  const file = await one(
    'INSERT INTO files (user_id, name, type, size) VALUES ($1, $2, $3, $4) RETURNING id',
    [user.id, name, 'application/pdf', 1000],
  );
  for (const [index, content] of chunks.entries()) {
    await db.pool.query(
      'INSERT INTO file_chunks (file_id, chunk_index, content, metadata) VALUES ($1, $2, $3, $4::jsonb)',
      [file.id, index, content, JSON.stringify({ type: 'text' })],
    );
  }
  return file.id;
}

async function seedConversation(user, title, exchange) {
  const session = await one(
    'INSERT INTO study_sessions (user_id, title, subject) VALUES ($1, $2, $3) RETURNING id', [user.id, title, 'General'],
  );
  let at = Date.now() - 60_000;
  for (const [role, content] of exchange) {
    at += 1000;
    await db.pool.query(
      `INSERT INTO chat_conversations (user_id, session_id, message_id, role, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [user.id, session.id, crypto.randomUUID(), role, content, new Date(at)],
    );
  }
  return session.id;
}

/** A signed-in, paying student with one processed file whose text carries a marker only that file has. */
async function newStudent() {
  const user = await createTestUser(db.pool);
  const marker = newMarker();
  const fileName = `notes-${marker.toLowerCase()}.pdf`;
  const fileId = await seedFile(user, fileName, [notesWith(marker), 'Stomata let gases move in and out of the leaf.']);
  return { ...user, marker, fileName, fileId };
}

const single = (student) => ({ id: student.fileId, name: student.fileName });
const multiple = (...students) => ({
  id: `multiple-${Date.now()}`,
  type: 'multiple',
  name: students.map((student) => student.fileName).join(', '),
  files: students.map((student) => ({ id: student.fileId, name: student.fileName })),
});
const folder = (...students) => ({
  id: crypto.randomUUID(),
  type: 'folder',
  name: 'Biology',
  fileCount: students.length,
  processedFiles: students.map((student) => ({ id: student.fileId, name: student.fileName, status: 'processed' })),
});

const sseEvents = (text) => text.split('\n\n')
  .filter((block) => block.startsWith('data: '))
  .map((block) => JSON.parse(block.slice('data: '.length)));

/**
 * Send one Tutor question and report everything that came of it: the HTTP
 * answer, every message the model was asked to complete, and what was written
 * to the chat tables for this student.
 *
 * /message keeps a per-student cache of answers keyed on the question; each
 * call starts with that cache empty unless the test is about the cache.
 */
async function ask(endpoint, student, { message = QUESTION, fileContext, conversationId, keepAnswerCache = false } = {}) {
  if (!keepAnswerCache) semanticCache.cache.clear();
  ai.generate.mockClear();
  ai.stream.mockClear();
  const before = { messages: await messagesOf(student), sessions: await sessionsOf(student) };

  const body = { message };
  if (fileContext !== undefined) body.fileContext = fileContext;
  if (conversationId !== undefined) body.conversationId = conversationId;
  const response = await request(app).post(`/api/chat${endpoint.path}`).set(authHeader(student.token)).send(body);

  const calls = [...ai.generate.mock.calls, ...ai.stream.mock.calls].map(([call]) => call);
  const result = {
    status: response.status,
    headers: response.headers,
    body: response.body,
    raw: response.text ?? '',
    aiCalls: calls.length,
    // Everything the model would have read: system prompt, history and the question with its file text.
    prompt: calls.map((call) => call.messages
      .map((entry) => (typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content)))
      .join('\n')).join('\n'),
    question: calls.map((call) => call.messages.at(-1).content).join('\n'),
  };

  if ((response.headers['content-type'] || '').startsWith('text/event-stream')) {
    result.events = sseEvents(result.raw);
    const done = result.events.find((event) => event.type === 'done');
    result.answer = done?.fullContent;
    result.conversationId = done?.conversationId;
  } else {
    result.answer = response.body?.response;
    result.conversationId = response.body?.conversationId;
  }

  if (response.status === 200 && result.answer) {
    const saved = await waitFor(async () => (await messagesOf(student)) >= before.messages + 2);
    if (!saved) throw new Error(`${endpoint.name}: the exchange was never saved`);
  }
  result.written = {
    messages: (await messagesOf(student)) - before.messages,
    sessions: (await sessionsOf(student)) - before.sessions,
  };
  return result;
}

const as = (student) => ({
  get: (url) => request(app).get(`/api/chat${url}`).set(authHeader(student.token)),
  post: (url, body) => request(app).post(`/api/chat${url}`).set(authHeader(student.token)).send(body),
  patch: (url, body) => request(app).patch(`/api/chat${url}`).set(authHeader(student.token)).send(body),
  delete: (url) => request(app).delete(`/api/chat${url}`).set(authHeader(student.token)),
});

/** Run `run` while a database function the routes prefer does not exist, so they take their fallback queries. */
async function withoutFunction(name, run) {
  await db.pool.query(`ALTER FUNCTION ${name} RENAME TO ${name}_hidden`);
  database.clearSchemaCache();
  try {
    return await run();
  } finally {
    await db.pool.query(`ALTER FUNCTION ${name}_hidden RENAME TO ${name}`);
    database.clearSchemaCache();
  }
}

beforeAll(async () => {
  // The handlers log every request in full; keep the run readable.
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) vi.spyOn(console, method).mockImplementation(() => {});

  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });

  app = express();
  app.use(cookieParser());
  app.use(express.json({ limit: '5mb' }));
  app.use(sanitizeInput);
  app.use(dbOutageGuard);
  app.use('/api/chat', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, userChatLimiter, chatRouter);
  app.use(sanitizeError);
  app.use((req, res) => res.status(404).json({ error: { message: 'Route not found' } }));

  owner = await newStudent();
  owner.chatMarker = newMarker();
  owner.conversationId = await seedConversation(owner, `Private revision ${owner.chatMarker}`, [
    ['user', `My exam access code is ${owner.chatMarker}, please remember it`],
    ['assistant', `I will remember that your exam access code is ${owner.chatMarker}.`],
  ]);
});

afterAll(async () => {
  await closePool();
  await db?.drop();
  vi.restoreAllMocks();
});

beforeEach(() => {
  semanticCache.cache.clear();
  sessionCache.clear();
  ai.generate.mockReset();
  ai.stream.mockReset();
  // A model that quotes what it was given.
  ai.generate.mockImplementation(async ({ messages }) => ({ content: `Model answer. I was given: ${messages.at(-1).content}` }));
  ai.stream.mockImplementation(async function* quote({ messages }) {
    yield 'Model answer. ';
    yield `I was given: ${messages.at(-1).content}`;
  });
});

/* ------------------------------------------------- file context, per route */

describe.each(ENDPOINTS)('$name', (endpoint) => {
  it("answers 404 for a single-file context naming another student's file, before the model or the chat tables are touched", async () => {
    const intruder = await newStudent();

    const result = await ask(endpoint, intruder, { fileContext: { id: owner.fileId, name: owner.fileName } });

    expect(result.status).toBe(404);
    expect(result.body).toEqual(FILE_NOT_FOUND);
    expect(result.headers['content-type']).toMatch(/^application\/json/);
    expect(result.aiCalls).toBe(0);
    expect(result.written).toEqual({ messages: 0, sessions: 0 });
    expect(result.raw).not.toContain(owner.marker);

    // The same without a name, and with the intruder's own file name attached to the owner's id.
    for (const fileContext of [{ id: owner.fileId }, { id: owner.fileId, name: intruder.fileName }]) {
      const again = await ask(endpoint, intruder, { fileContext });
      expect(again.status).toBe(404);
      expect(again.body).toEqual(FILE_NOT_FOUND);
      expect(again.aiCalls).toBe(0);
      expect(again.written).toEqual({ messages: 0, sessions: 0 });
    }
    // Nothing of the owner's changed either.
    expect(await count('files WHERE id = $1 AND user_id = $2', [owner.fileId, owner.id])).toBe(1);
  });

  it("reads only the asker's own files from a multiple-file context that also names another student's file", async () => {
    const intruder = await newStudent();

    const result = await ask(endpoint, intruder, { fileContext: multiple(owner, intruder) });

    expect(result.status).toBe(200);
    expect(result.aiCalls).toBe(1);
    expect(result.question).toContain(intruder.marker);
    expect(result.question).toContain(`User question: ${QUESTION}`);
    expect(result.prompt).not.toContain(owner.marker);
    expect(result.prompt).not.toContain(owner.fileName); // the foreign entry is gone, name and all
    expect(result.raw).not.toContain(owner.marker);
    expect(result.written).toEqual({ messages: 2, sessions: 1 });
    if (endpoint.path === '/message') {
      // The context handed back to the client lists only the file that was used.
      expect(result.body.fileContext.files).toEqual([{ id: intruder.fileId, name: intruder.fileName }]);
    }

    // The other student's file first, last, twice, or alone: never read.
    for (const fileContext of [multiple(intruder, owner), multiple(owner, owner, intruder), multiple(owner)]) {
      const again = await ask(endpoint, intruder, { fileContext });
      expect(again.status).toBe(200);
      expect(again.aiCalls).toBe(1);
      expect(again.prompt).not.toContain(owner.marker);
      expect(again.raw).not.toContain(owner.marker);
    }
    // Nothing the model said about it was stored for the intruder.
    expect(await count('chat_conversations WHERE user_id = $1 AND content LIKE $2', [intruder.id, `%${owner.marker}%`])).toBe(0);
  });

  it("reads only the asker's own files from a folder context whose processedFiles name another student's file", async () => {
    const intruder = await newStudent();

    const foreignOnly = await ask(endpoint, intruder, { fileContext: folder(owner) });
    expect(foreignOnly.status).toBe(200);
    expect(foreignOnly.aiCalls).toBe(1);
    expect(foreignOnly.prompt).not.toContain(owner.marker);
    expect(foreignOnly.raw).not.toContain(owner.marker);

    const mixed = await ask(endpoint, intruder, { fileContext: folder(owner, intruder) });
    expect(mixed.status).toBe(200);
    expect(mixed.question).toContain(intruder.marker);
    expect(mixed.prompt).not.toContain(owner.marker);
    expect(mixed.raw).not.toContain(owner.marker);

    // The older status value the non-streaming route also accepts.
    const alreadyProcessed = folder(owner, intruder);
    alreadyProcessed.processedFiles.forEach((file) => { file.status = 'already_processed'; });
    const older = await ask(endpoint, intruder, { fileContext: alreadyProcessed });
    expect(older.status).toBe(200);
    expect(older.prompt).not.toContain(owner.marker);
  });

  it("does not read another student's file named by the top-level id or name of a list context", async () => {
    const intruder = await newStudent();
    const contexts = [
      { ...multiple(intruder), id: owner.fileId, name: owner.fileName },
      { ...multiple(owner), id: owner.fileId, name: owner.fileName },
      { ...folder(intruder), id: owner.fileId, name: owner.fileName },
      { ...folder(owner), id: owner.fileId, name: owner.fileName },
      { type: 'folder', id: owner.fileId, name: owner.fileName, fileCount: 1, processedFiles: [] },
      { type: 'multiple', id: owner.fileId, name: owner.fileName, files: [] },
    ];
    for (const fileContext of contexts) {
      const result = await ask(endpoint, intruder, { fileContext });
      expect(result.status).toBe(200);
      expect(result.prompt).not.toContain(owner.marker);
      expect(result.raw).not.toContain(owner.marker);
    }

    // A context that says it is a list but carries no list is a single file: refused.
    for (const fileContext of [
      { type: 'multiple', id: owner.fileId, name: owner.fileName },
      { type: 'folder', id: owner.fileId, name: owner.fileName, fileCount: 1 },
      { type: 'folder', id: owner.fileId, files: [{ id: intruder.fileId, name: intruder.fileName }] },
      { type: 'multiple', id: owner.fileId, processedFiles: [{ id: intruder.fileId, name: intruder.fileName, status: 'processed' }] },
    ]) {
      const result = await ask(endpoint, intruder, { fileContext });
      expect(result.status).toBe(404);
      expect(result.body).toEqual(FILE_NOT_FOUND);
      expect(result.aiCalls).toBe(0);
    }
  });

  it("gives the owner the text of the owner's own file, in every context shape", async () => {
    for (const fileContext of [single(owner), { id: owner.fileId }, multiple(owner), folder(owner)]) {
      const result = await ask(endpoint, owner, { fileContext });
      expect(result.status).toBe(200);
      expect(result.aiCalls).toBe(1);
      expect(result.question).toContain(owner.marker);
      expect(result.question).toContain(`User question: ${QUESTION}`);
      expect(result.answer).toContain(owner.marker);
      expect(result.written).toEqual({ messages: 2, sessions: 1 });
    }
    // And a question without any file is an ordinary question.
    const plain = await ask(endpoint, owner, {});
    expect(plain.status).toBe(200);
    expect(plain.question).toBe(QUESTION);
  });

  it('answers 404 for a file that does not exist or an id that is not an id, and drops such entries from lists: never a 500', async () => {
    const intruder = await newStudent();
    const missing = crypto.randomUUID();
    const malformed = ['not-a-uuid', "' OR 1=1 --", `${owner.fileId}x`, owner.fileId.slice(0, -1), '*', '%', '', 'null', 'undefined'];

    for (const id of [missing, ...malformed]) {
      const result = await ask(endpoint, intruder, { fileContext: { id, name: owner.fileName } });
      expect(result.status).toBe(404);
      expect(result.body).toEqual(FILE_NOT_FOUND);
      expect(result.aiCalls).toBe(0);
      expect(result.written).toEqual({ messages: 0, sessions: 0 });
    }

    const entries = [missing, ...malformed].map((id) => ({ id, name: 'gone.pdf', status: 'processed' }));
    const junk = [null, 'a string', 7, {}, { name: 'no id' }, { id: { $ne: null } }, { id: [owner.fileId] }];
    for (const fileContext of [
      { type: 'multiple', files: [...entries, ...junk, { id: intruder.fileId, name: intruder.fileName }] },
      { type: 'multiple', files: [...entries, ...junk] },
      { type: 'folder', id: crypto.randomUUID(), name: 'Biology', fileCount: 3, processedFiles: [...entries, ...junk, { id: intruder.fileId, name: intruder.fileName, status: 'processed' }] },
      { type: 'folder', id: missing, name: 'Biology', fileCount: 3, processedFiles: [...entries, ...junk] },
    ]) {
      const result = await ask(endpoint, intruder, { fileContext });
      expect(result.status).toBe(200);
      expect(result.aiCalls).toBe(1);
      expect(result.prompt).not.toContain(owner.marker);
      const own = (fileContext.files || fileContext.processedFiles).some((entry) => entry?.id === intruder.fileId);
      if (own) expect(result.question).toContain(intruder.marker);
    }

    // An id of the wrong type does not get past validation.
    for (const id of [42, { $ne: null }, [owner.fileId], true]) {
      const result = await ask(endpoint, intruder, { fileContext: { id } });
      expect(result.status).toBe(400);
      expect(result.aiCalls).toBe(0);
    }
  });

  it("does not fall back to another student's file that has the same name as the asker's unprocessed file", async () => {
    const intruder = await newStudent();
    // The intruder owns a file with the owner's file name and no text of its own.
    const emptyTwin = await seedFile(intruder, owner.fileName, []);

    const result = await ask(endpoint, intruder, { fileContext: { id: emptyTwin, name: owner.fileName } });
    expect(result.status).toBe(200);
    expect(result.aiCalls).toBe(1);
    expect(result.prompt).not.toContain(owner.marker);
    expect(result.raw).not.toContain(owner.marker);
    expect(result.question).toContain(`User question: ${QUESTION}`);

    // The fallback itself still works, within the student's own files.
    const twinMarker = newMarker();
    await seedFile(intruder, owner.fileName, [notesWith(twinMarker)]);
    const own = await ask(endpoint, intruder, { fileContext: { id: emptyTwin, name: owner.fileName } });
    expect(own.status).toBe(200);
    expect(own.question).toContain(twinMarker);
    expect(own.prompt).not.toContain(owner.marker);
  });

  it("does not read, or write into, another student's conversation named by conversationId", async () => {
    const intruder = await newStudent();
    const ownerRows = () => db.pool.query(
      'SELECT user_id, role, content FROM chat_conversations WHERE session_id = $1 ORDER BY created_at', [owner.conversationId],
    ).then((result) => result.rows);
    const before = await ownerRows();
    expect(before).toHaveLength(2);

    const result = await ask(endpoint, intruder, { conversationId: owner.conversationId, fileContext: single(intruder) });

    expect(result.status).toBe(200);
    expect(result.aiCalls).toBe(1);
    expect(result.prompt).not.toContain(owner.chatMarker);
    expect(result.raw).not.toContain(owner.chatMarker);
    expect(result.question).toContain(intruder.marker);

    // The owner's conversation is exactly as it was…
    expect(await ownerRows()).toEqual(before);
    expect((await one('SELECT user_id, title FROM study_sessions WHERE id = $1', [owner.conversationId])))
      .toEqual({ user_id: owner.id, title: `Private revision ${owner.chatMarker}` });
    // …and the exchange went to a conversation of the asker's own.
    expect(result.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.conversationId).not.toBe(owner.conversationId);
    expect((await one('SELECT user_id FROM study_sessions WHERE id = $1', [result.conversationId])).user_id).toBe(intruder.id);
    const saved = await db.pool.query('SELECT session_id FROM chat_conversations WHERE user_id = $1', [intruder.id]);
    expect(saved.rows).toEqual([{ session_id: result.conversationId }, { session_id: result.conversationId }]);

    // The owner continuing that conversation does get its history.
    const continued = await ask(endpoint, owner, { conversationId: owner.conversationId, message: 'What was my exam access code again' });
    expect(continued.status).toBe(200);
    expect(continued.prompt).toContain(owner.chatMarker);
    expect(continued.conversationId).toBe(owner.conversationId);
    // Put the owner's conversation back the way the other tests expect it.
    await db.pool.query('DELETE FROM chat_conversations WHERE session_id = $1 AND content NOT LIKE $2', [owner.conversationId, `%${owner.chatMarker}%`]);
    expect(await ownerRows()).toEqual(before);
  });

  it("never serves one student an answer that was built from another student's file", async () => {
    const intruder = await newStudent();

    // The owner asks about the owner's file; whatever the route caches, it caches now.
    const first = await ask(endpoint, owner, { fileContext: multiple(owner) });
    expect(first.status).toBe(200);
    expect(first.answer).toContain(owner.marker);

    // The same question, word for word, from another student: without a file, and with their own.
    const bare = await ask(endpoint, intruder, { keepAnswerCache: true });
    expect(bare.status).toBe(200);
    expect(bare.aiCalls).toBe(1); // answered by the model, not from the owner's cached answer
    expect(bare.question).toBe(QUESTION);
    expect(bare.raw).not.toContain(owner.marker);

    const withOwnFile = await ask(endpoint, intruder, { fileContext: multiple(owner, intruder), keepAnswerCache: true });
    expect(withOwnFile.status).toBe(200);
    expect(withOwnFile.raw).not.toContain(owner.marker);
    expect(withOwnFile.prompt).not.toContain(owner.marker);

    expect(await count('chat_conversations WHERE user_id = $1 AND content LIKE $2', [intruder.id, `%${owner.marker}%`])).toBe(0);
  });
});

/* ---------------------------------------------------------- fallback paths */

describe('when the database functions the chat routes prefer are missing (fallback queries)', () => {
  it("POST /message still reads only the asker's own files", async () => {
    const intruder = await newStudent();
    await withoutFunction('get_chat_file_chunks', async () => {
      const endpoint = ENDPOINTS[0];
      for (const fileContext of [multiple(owner, intruder), folder(owner, intruder)]) {
        const result = await ask(endpoint, intruder, { fileContext });
        expect(result.status).toBe(200);
        expect(result.question).toContain(intruder.marker);
        expect(result.prompt).not.toContain(owner.marker);
        expect(result.raw).not.toContain(owner.marker);
      }
      for (const fileContext of [multiple(owner), folder(owner)]) {
        const result = await ask(endpoint, intruder, { fileContext });
        expect(result.status).toBe(200);
        expect(result.prompt).not.toContain(owner.marker);
      }
      const single404 = await ask(endpoint, intruder, { fileContext: single(owner) });
      expect(single404.status).toBe(404);

      const own = await ask(endpoint, owner, { fileContext: multiple(owner) });
      expect(own.question).toContain(owner.marker);
    });
  });

  it.each(ENDPOINTS)("$name does not put another student's conversation into the prompt", async (endpoint) => {
    const intruder = await newStudent();
    await withoutFunction('get_conversation_messages', async () => {
      const result = await ask(endpoint, intruder, { conversationId: owner.conversationId });
      expect(result.status).toBe(200);
      expect(result.aiCalls).toBe(1);
      expect(result.prompt).not.toContain(owner.chatMarker);
      expect(result.raw).not.toContain(owner.chatMarker);
      expect(await count('chat_conversations WHERE session_id = $1', [owner.conversationId])).toBe(2);
    });
  });

  it("GET /history still lists only the caller's conversations", async () => {
    const intruder = await newStudent();
    const own = await seedConversation(intruder, 'My own chat', [['user', 'hello there'], ['assistant', 'hello']]);
    await withoutFunction('get_user_chat_sessions', async () => {
      const response = await as(intruder).get('/history');
      expect(JSON.stringify(response.body)).not.toContain(owner.chatMarker);
      expect(JSON.stringify(response.body)).not.toContain(owner.conversationId);
      if (response.status === 200) expect(response.body.conversations.map((entry) => entry.id)).toEqual([own]);
      else expect(response.status).toBe(500);
    });
  });
});

/* ------------------------------------------------------- the pieces beneath */

describe('ownership checks on the real database', () => {
  it('ownFileContext and get_chat_file_chunks only see the given student\'s files', async () => {
    const intruder = await newStudent();

    expect(await ownFileContext(database, single(owner), intruder.id)).toEqual({ context: null, denied: true });
    expect(await ownFileContext(database, single(owner), owner.id)).toEqual({ context: single(owner), denied: false });
    // No user at all owns nothing.
    for (const nobody of [undefined, null]) {
      expect(await ownFileContext(database, single(owner), nobody)).toEqual({ context: null, denied: true });
      expect((await ownFileContext(database, multiple(owner, intruder), nobody)).context.files).toEqual([]);
    }
    const mixed = await ownFileContext(database, multiple(owner, intruder), intruder.id);
    expect(mixed.context.files).toEqual([{ id: intruder.fileId, name: intruder.fileName }]);

    const chunks = await database.rpc('get_chat_file_chunks', {
      p_file_ids: [owner.fileId, intruder.fileId], p_chunk_limit: 10, p_user_id: intruder.id,
    });
    expect(chunks.error).toBeNull();
    expect(chunks.data.map((row) => row.file_id)).toEqual([intruder.fileId]);
    expect(JSON.stringify(chunks.data)).not.toContain(owner.marker);

    const history = await database.rpc('get_conversation_messages', {
      p_conversation_id: owner.conversationId, p_user_id: intruder.id, p_limit: 20,
    });
    expect(history.data).toEqual([]);
  });

  it('POST /process-files builds a context from the caller\'s own files only', async () => {
    const intruder = await newStudent();

    const mixed = await as(intruder).post('/process-files', { fileIds: [owner.fileId, intruder.fileId, crypto.randomUUID()] });
    expect(mixed.status).toBe(200);
    expect(mixed.body.fileContext.type).toBe('multiple');
    expect(mixed.body.fileContext.files).toEqual([{ id: intruder.fileId, name: intruder.fileName, type: 'application/pdf', size: 1000 }]);
    expect(mixed.body.fileContext.name).toBe(intruder.fileName);
    expect(JSON.stringify(mixed.body)).not.toContain(owner.fileName);

    const foreignOnly = await as(intruder).post('/process-files', { fileIds: [owner.fileId] });
    expect(foreignOnly.status).toBe(200);
    expect(foreignOnly.body.fileContext.files).toEqual([]);
    expect(JSON.stringify(foreignOnly.body)).not.toContain(owner.fileName);

    for (const fileIds of [['not-a-uuid'], [], 'nope', [owner.fileId, "' OR 1=1 --"]]) {
      expect((await as(intruder).post('/process-files', { fileIds })).status).toBe(400);
    }
  });
});

/* ------------------------------------------------------------ conversations */

describe('conversations', () => {
  it("GET /history lists only the caller's conversations", async () => {
    const intruder = await newStudent();
    const second = await seedConversation(owner, 'Second private chat', [['user', 'another question'], ['assistant', 'another answer']]);
    const own = await seedConversation(intruder, 'My own chat', [['user', 'hello there'], ['assistant', 'hello to you']]);

    const mine = await as(intruder).get('/history');
    expect(mine.status).toBe(200);
    expect(mine.body.conversations.map((entry) => entry.id)).toEqual([own]);
    expect(mine.body.conversations[0]).toMatchObject({ title: 'My own chat', last_message: 'hello to you', message_count: 2 });
    expect(JSON.stringify(mine.body)).not.toContain(owner.chatMarker);

    const theirs = await as(owner).get('/history');
    expect(theirs.status).toBe(200);
    const ids = theirs.body.conversations.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining([owner.conversationId, second]));
    expect(ids).not.toContain(own);
    expect(JSON.stringify(theirs.body)).not.toContain('hello to you');

    // Asked again (now cached per student), and with paging parameters: still each their own.
    expect((await as(intruder).get('/history')).body.conversations.map((entry) => entry.id)).toEqual([own]);
    expect((await as(intruder).get('/history?page=1&limit=20')).body.conversations.map((entry) => entry.id)).toEqual([own]);
    expect((await as(intruder).get('/history?page=1&limit=100')).body.conversations.map((entry) => entry.id)).toEqual([own]);

    // A student with no conversations sees none.
    const fresh = await createTestUser(db.pool);
    expect((await as(fresh).get('/history')).body.conversations).toEqual([]);

    await db.pool.query('DELETE FROM chat_conversations WHERE session_id = $1', [second]);
    await db.pool.query('DELETE FROM study_sessions WHERE id = $1', [second]);
  });

  it("GET /conversation/:id answers 404 for another student's conversation, also right after its owner read it", async () => {
    const intruder = await newStudent();
    const url = `/conversation/${owner.conversationId}`;

    const cold = await as(intruder).get(url);
    expect(cold.status).toBe(404);
    expect(cold.body).toEqual({ error: { message: 'Conversation not found' } });

    // The owner reads it: the route caches the conversation and its messages.
    const read = await as(owner).get(url);
    expect(read.status).toBe(200);
    expect(read.body.conversation).toMatchObject({ id: owner.conversationId, title: `Private revision ${owner.chatMarker}` });
    expect(read.body.conversation.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(read.body.conversation.messages[0].content).toContain(owner.chatMarker);
    const cached = await as(owner).get(url);
    expect(cached.status).toBe(200);
    expect(cached.body.conversation.messages).toEqual(read.body.conversation.messages);

    for (const attempt of [url, `${url}?page=1&limit=50`, `${url}?page=1`, `${url}?limit=2`]) {
      const warm = await as(intruder).get(attempt);
      expect(warm.status).toBe(404);
      expect(JSON.stringify(warm.body)).not.toContain(owner.chatMarker);
      expect(warm.body).toEqual({ error: { message: 'Conversation not found' } });
    }
  });

  it("another student can neither rename nor delete a conversation", async () => {
    const intruder = await newStudent();
    const url = `/conversation/${owner.conversationId}`;
    await as(owner).get(url); // warm the caches the routes consult

    const renamed = await as(intruder).patch(url, { title: 'Taken over' });
    expect(renamed.status).toBe(404);
    expect(JSON.stringify(renamed.body)).not.toContain(owner.chatMarker);

    const deleted = await as(intruder).delete(url);
    expect(deleted.status).toBe(404);
    expect(deleted.body).toEqual({ error: { message: 'Conversation not found' } });

    expect(await one('SELECT user_id, title FROM study_sessions WHERE id = $1', [owner.conversationId]))
      .toEqual({ user_id: owner.id, title: `Private revision ${owner.chatMarker}` });
    expect(await count('chat_conversations WHERE session_id = $1', [owner.conversationId])).toBe(2);
    // The owner still reads it in full.
    const read = await as(owner).get(url);
    expect(read.status).toBe(200);
    expect(read.body.conversation.messages).toHaveLength(2);
  });

  it('the owner can delete a conversation, and only then is it gone', async () => {
    const intruder = await newStudent();
    const doomed = await seedConversation(owner, 'To be deleted', [['user', 'delete me'], ['assistant', 'as you wish']]);

    expect((await as(intruder).delete(`/conversation/${doomed}`)).status).toBe(404);
    expect(await count('chat_conversations WHERE session_id = $1', [doomed])).toBe(2);

    const deleted = await as(owner).delete(`/conversation/${doomed}`);
    expect(deleted.status).toBe(200);
    expect(await count('chat_conversations WHERE session_id = $1', [doomed])).toBe(0);
    expect(await count('study_sessions WHERE id = $1', [doomed])).toBe(0);
    expect((await as(owner).get(`/conversation/${doomed}`)).status).toBe(404);
    expect((await as(owner).delete(`/conversation/${doomed}`)).status).toBe(404);
    // The owner's other conversation was not touched.
    expect(await count('chat_conversations WHERE session_id = $1', [owner.conversationId])).toBe(2);
  });

  it('ids that are not ids are not found, never a 500', async () => {
    const intruder = await newStudent();
    for (const id of ['not-a-uuid', crypto.randomUUID(), 'null', '%27%20OR%201%3D1%20--']) {
      expect((await as(intruder).get(`/conversation/${id}`)).status).toBe(404);
      expect((await as(intruder).delete(`/conversation/${id}`)).status).toBe(404);
    }
  });

  it('every chat route needs a signed-in, paying student', async () => {
    const calls = () => [
      request(app).post('/api/chat/message').send({ message: QUESTION, fileContext: single(owner) }),
      request(app).post('/api/chat/message/stream').send({ message: QUESTION, fileContext: single(owner) }),
      request(app).post('/api/chat/process-files').send({ fileIds: [owner.fileId] }),
      request(app).get('/api/chat/history'),
      request(app).get(`/api/chat/conversation/${owner.conversationId}`),
      request(app).delete(`/api/chat/conversation/${owner.conversationId}`),
    ];
    for (const call of calls()) expect((await call).status).toBe(401);
    for (const call of calls()) expect((await call.set(authHeader('not-a-real-token'))).status).toBe(401);

    const free = await createTestUser(db.pool, { tier: 'free' });
    for (const call of calls()) {
      const response = await call.set(authHeader(free.token));
      expect(response.status).toBe(402);
      expect(response.body.error.code).toBe('WEB_PAID_ONLY');
    }
    expect(ai.generate).not.toHaveBeenCalled();
    expect(ai.stream).not.toHaveBeenCalled();
    expect(await count('chat_conversations WHERE session_id = $1', [owner.conversationId])).toBe(2);
  });
});

/* ------------------------------------------------------------------ outages */

describe('when the database cannot be reached', () => {
  function expectUnavailable(result) {
    expect(result.status).toBe(503);
    expect(result.body).toEqual(UNAVAILABLE);
    expect(result.headers['retry-after']).toBe('5');
  }

  const post = (endpoint, student, fileContext) => {
    ai.generate.mockClear();
    ai.stream.mockClear();
    return request(app).post(`/api/chat${endpoint.path}`).set(authHeader(student.token)).send({ message: QUESTION, fileContext });
  };

  /** A listener that hangs up on everyone: what a database that just went away looks like from here. */
  async function unreachableDatabase() {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `postgresql://postgres:postgres@127.0.0.1:${server.address().port}/postgres`,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  it.each(ENDPOINTS)('$name answers the retryable 503, not 404 and not 401, while the whole database is down', async (endpoint) => {
    const intruder = await newStudent();
    const down = await unreachableDatabase();
    await configureDatabase({ connectionString: down.url });
    try {
      for (const fileContext of [single(owner), single(intruder), multiple(owner, intruder), folder(owner), undefined]) {
        expectUnavailable(await post(endpoint, intruder, fileContext));
        expect(ai.generate).not.toHaveBeenCalled();
        expect(ai.stream).not.toHaveBeenCalled();
      }
    } finally {
      await configureDatabase({ connectionString: db.url });
      await down.close();
    }

    // Back again: the same session works, the refusal is a 404 again and the student's own file is read.
    expect(await messagesOf(intruder)).toBe(0);
    expect((await ask(endpoint, intruder, { fileContext: single(owner) })).status).toBe(404);
    const own = await ask(endpoint, intruder, { fileContext: single(intruder) });
    expect(own.status).toBe(200);
    expect(own.question).toContain(intruder.marker);
  });

  it.each(ENDPOINTS)('$name answers the retryable 503 when the connection is lost at the ownership check itself', async (endpoint) => {
    const intruder = await newStudent();

    // Every statement that reads the files table fails the way a dropped
    // connection does; everything before it (sign-in, profile, paywall, usage
    // limit) reaches the real database. The request therefore gets as far as
    // the handler's own lookup of who owns the files.
    const pool = getPool();
    const connect = pool.connect.bind(pool);
    const patched = new Set();
    const statements = [];
    const lost = [];
    const spy = vi.spyOn(pool, 'connect').mockImplementation(async () => {
      const client = await connect();
      if (!patched.has(client)) {
        patched.add(client);
        const run = client.query;
        client.query = function query(text, ...rest) {
          const sql = typeof text === 'string' ? text : String(text?.text);
          statements.push(sql);
          if (/\bfrom\s+("?public"?\.)?"?files"?\b/i.test(sql)) {
            lost.push(sql);
            return Promise.reject(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
          }
          return run.call(this, text, ...rest);
        };
      }
      return client;
    });

    try {
      for (const fileContext of [single(owner), single(intruder), multiple(owner, intruder), folder(owner, intruder)]) {
        statements.length = 0;
        lost.length = 0;
        const response = await post(endpoint, intruder, fileContext);
        expectUnavailable(response);
        expect(response.headers['content-type']).toMatch(/^application\/json/);
        // It was the ownership lookup that failed, the request stopped there…
        expect(lost).toHaveLength(1);
        expect(lost[0]).toMatch(/user_id/);
        const afterLoss = statements.slice(statements.indexOf(lost[0]) + 1).join('\n');
        expect(afterLoss).not.toMatch(/file_chunks|get_chat_file_chunks/);
        // …and nothing was sent to the model.
        expect(ai.generate).not.toHaveBeenCalled();
        expect(ai.stream).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
      for (const client of patched) delete client.query;
    }

    expect(await messagesOf(intruder)).toBe(0);
    expect(await sessionsOf(intruder)).toBe(0);
    const own = await ask(endpoint, intruder, { fileContext: single(intruder) });
    expect(own.status).toBe(200);
    expect(own.question).toContain(intruder.marker);
    expect((await ask(endpoint, intruder, { fileContext: single(owner) })).status).toBe(404);
  });
});
