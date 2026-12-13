/**
 * Database outages, for real: this file starts its own PostgreSQL server,
 * stops it while statements are in flight, and starts it again on the same
 * port and data directory.
 *
 * What must hold:
 *  - everything that talks to the database fails with the retryable
 *    "unavailable" error (never a crash, never an unhandled rejection);
 *  - over HTTP that is a 503 with `retryable: true` and Retry-After — not a
 *    401 for a signed-in user, not a 404, not an empty list;
 *  - when the server is back the same pool works again without a restart,
 *    the data is still there, and a session that was valid before is valid.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { startRestartablePostgres } from '../helpers/pg.js';
import { authHeader, createTestUser } from '../helpers/auth.js';
import { migrate } from '../../db/migrate.js';
import {
  checkDatabase,
  closePool,
  configureDatabase,
  databaseStatus,
  db,
  DbUnavailableError,
  getPool,
  isTransientDbError,
  query,
  withTransaction,
} from '../../db/index.js';
import { dbOutageGuard } from '../../db/http.js';
import { isConnectionError } from '../../db/processGuards.js';
import { asyncHandler, sanitizeError } from '../../middleware/errorSanitizer.middleware.js';
import { requireAuth } from '../../middleware/auth.middleware.js';
import { requirePaidWeb } from '../../middleware/requirePaidWeb.middleware.js';

const UNAVAILABLE = {
  error: {
    message: 'The service is temporarily unavailable. Please try again.',
    code: 'SERVICE_UNAVAILABLE',
    retryable: true,
  },
};

let server;
let user;
let app;
const strays = [];
const onUnhandledRejection = (reason) => strays.push({ kind: 'unhandledRejection', reason });
const onUncaughtException = (error) => strays.push({ kind: 'uncaughtException', error });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

async function waitForDatabase(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await checkDatabase();
    if (state.ok) return;
    if (Date.now() > deadline) throw new Error(`database did not come back: ${state.error}`);
    await sleep(200);
  }
}

function buildApp() {
  const api = express();
  api.use(cookieParser());
  api.use(express.json());
  api.use(dbOutageGuard);

  // The shapes real handlers have.
  api.get('/me', requireAuth, (req, res) => res.json({ id: req.userId, email: req.user.email }));
  api.get('/paid', requireAuth, requirePaidWeb, (req, res) => res.json({ tier: req.subscriptionTier }));
  api.get('/decks', requireAuth, async (req, res) => {
    const { data, error } = await db.from('flashcard_decks').select('id, name').eq('user_id', req.userId);
    if (error) return res.status(500).json({ error: { message: 'Failed to fetch decks' } });
    return res.json({ decks: data });
  });

  // Public handlers that turn any failed lookup into something else.
  api.get('/public/not-found', async (req, res) => {
    const { data, error } = await db.from('outage_notes').select('*').eq('id', 1).single();
    if (error || !data) return res.status(404).json({ error: { message: 'Not found' } });
    return res.json(data);
  });
  api.get('/public/unauthorized', async (req, res) => {
    const { data } = await db.from('outage_notes').select('*').eq('id', 1).maybeSingle();
    if (!data) return res.status(401).json({ error: { message: 'Authentication required' } });
    return res.json(data);
  });
  api.get('/public/empty-list', async (req, res) => {
    const { data } = await db.from('outage_notes').select('*').order('id');
    return res.json({ notes: data || [] });
  });
  api.get('/public/try-catch', async (req, res) => {
    try {
      const { rows } = await query('SELECT id, body FROM outage_notes ORDER BY id');
      return res.json({ notes: rows });
    } catch {
      return res.status(500).json({ error: { message: 'Something went wrong' } });
    }
  });
  api.get('/public/throws', asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT count(*)::int AS n FROM outage_notes');
    res.json({ n: rows[0].n });
  }));
  api.post('/public/write', asyncHandler(async (req, res) => {
    const { data, error } = await db.from('outage_notes').insert({ body: req.body.body }).select().single();
    if (error) throw error;
    res.status(201).json(data);
  }));
  api.get('/public/slow', async (req, res) => {
    const { data, error } = await db.rpc('outage_nap', { p_seconds: 60 });
    if (error) return res.status(404).json({ error: { message: 'Not found' } });
    return res.json({ data });
  });
  api.get('/public/no-database', (req, res) => res.json({ ok: true }));
  api.get('/public/bad-request', (req, res) => res.status(400).json({ error: { message: 'Bad request' } }));

  api.use(sanitizeError);
  return api;
}

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);

  server = await startRestartablePostgres();
  await migrate({ connectionString: server.url });
  await configureDatabase({ connectionString: server.url });
  await query('CREATE TABLE outage_notes (id serial PRIMARY KEY, body text NOT NULL)');
  await query(`INSERT INTO outage_notes (body) VALUES ('written before the outage')`);
  await query(`CREATE FUNCTION outage_nap(p_seconds double precision) RETURNS int LANGUAGE sql AS 'SELECT 1 FROM pg_sleep(p_seconds)'`);
  user = await createTestUser(getPool(), { tier: 'premium', platform: 'web' });
  await query('INSERT INTO flashcard_decks (user_id, name) VALUES ($1, $2)', [user.id, 'Kept deck']);
  app = buildApp();
});

afterAll(async () => {
  await closePool();
  await server?.destroy();
  process.off('unhandledRejection', onUnhandledRejection);
  process.off('uncaughtException', onUncaughtException);
});

describe('database outage and recovery', () => {
  it('works before the outage', async () => {
    expect((await query('SELECT 1 AS one')).rows[0].one).toBe(1);
    expect((await db.from('outage_notes').select('body').single()).data).toEqual({ body: 'written before the outage' });
    expect(databaseStatus().ok).toBe(true);

    const me = await request(app).get('/me').set(authHeader(user.token));
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(user.id);
    const viaCookie = await request(app).get('/me').set('Cookie', user.cookie);
    expect(viaCookie.status).toBe(200);
    const paid = await request(app).get('/paid').set(authHeader(user.token)).set('Origin', 'https://getbrainlift.app');
    expect(paid.status).toBe(200);
    const decks = await request(app).get('/decks').set(authHeader(user.token));
    expect(decks.body.decks).toHaveLength(1);
    const anonymous = await request(app).get('/me');
    expect(anonymous.status).toBe(401);
    const wrongToken = await request(app).get('/me').set(authHeader('not-a-session'));
    expect(wrongToken.status).toBe(401);
  });

  it('fails statements that are in flight when the server goes away', async () => {
    // Open a few idle connections too: losing those must not crash anything.
    await Promise.all([query('SELECT 1'), query('SELECT 1'), query('SELECT 1')]);

    const inFlight = {
      query: settle(query('SELECT pg_sleep(60)')),
      builder: db.rpc('outage_nap', { p_seconds: 60 }),
      transaction: settle(withTransaction(async (tx) => {
        await tx.query(`INSERT INTO outage_notes (body) VALUES ('never committed')`);
        await tx.query('SELECT pg_sleep(60)');
      })),
      txBuilder: settle(withTransaction(async (tx) => {
        const inserted = await tx.from('outage_notes').insert({ body: 'never committed either' });
        expect(inserted.error).toBeNull();
        const napped = await tx.rpc('outage_nap', { p_seconds: 60 });
        if (napped.error) throw napped.error;
      })),
      http: request(app).get('/public/slow').then((response) => response),
    };
    await sleep(500);

    await server.stop();

    const viaQuery = await inFlight.query;
    expect(viaQuery.error).toBeInstanceOf(DbUnavailableError);
    expect(viaQuery.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true });

    const viaBuilder = await inFlight.builder;
    expect(viaBuilder.data).toBeNull();
    expect(viaBuilder.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(viaBuilder.status).toBe(503);

    const viaTransaction = await inFlight.transaction;
    expect(viaTransaction.error).toBeInstanceOf(DbUnavailableError);
    const viaTxBuilder = await inFlight.txBuilder;
    expect(viaTxBuilder.error).toBeInstanceOf(DbUnavailableError);

    // A request that was waiting on the database is told to retry.
    const viaHttp = await inFlight.http;
    expect(viaHttp.status).toBe(503);
    expect(viaHttp.headers['retry-after']).toBe('5');
    expect(viaHttp.body).toEqual(UNAVAILABLE);
  });

  it('answers every database call with the retryable error while the server is down', async () => {
    await expect(query('SELECT 1')).rejects.toBeInstanceOf(DbUnavailableError);
    await expect(query('SELECT 1')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true,
      message: 'The service is temporarily unavailable. Please try again.',
    });

    const chains = [
      db.from('outage_notes').select('*'),
      db.from('outage_notes').select('*', { count: 'exact', head: true }),
      db.from('outage_notes').select('*').eq('id', 1).single(),
      db.from('outage_notes').select('*').eq('id', 1).maybeSingle(),
      db.from('outage_notes').insert({ body: 'x' }).select().single(),
      db.from('outage_notes').update({ body: 'y' }).eq('id', 1),
      db.from('outage_notes').upsert({ id: 1, body: 'z' }),
      db.from('outage_notes').delete().eq('id', 1),
      db.from('quizzes').select('*, quiz_attempts(score)'),
      db.rpc('outage_nap', { p_seconds: 0 }),
      db.rpc('a_function_never_seen_before', { x: 1 }),
    ];
    for (const chain of chains) {
      const { data, error, count, status } = await chain;
      expect(data).toBeNull();
      expect(count).toBeNull();
      expect(status).toBe(503);
      expect(error.code).toBe('SERVICE_UNAVAILABLE');
      expect(error.retryable).toBe(true);
      // Not mistaken for "no row": code that checks PGRST116 must not treat an outage as absence.
      expect(error.code).not.toBe('PGRST116');
      expect(isTransientDbError(error)).toBe(true);
    }

    await expect(withTransaction(async (tx) => tx.query('SELECT 1'))).rejects.toBeInstanceOf(DbUnavailableError);
    await expect(db.from('outage_notes').select('*').throwOnError()).rejects.toBeInstanceOf(DbUnavailableError);

    const state = await checkDatabase();
    expect(state).toMatchObject({ ok: false, transient: true });
    expect(databaseStatus().ok).toBe(false);
  });

  it('answers HTTP requests with 503 + Retry-After, never 401/404/empty data', async () => {
    const expectUnavailable = (response) => {
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('5');
      expect(response.body).toEqual(UNAVAILABLE);
    };

    expectUnavailable(await request(app).post('/public/write').send({ body: 'during outage' }));

    // A signed-in user is not told to sign in again.
    expectUnavailable(await request(app).get('/me').set(authHeader(user.token)));
    expectUnavailable(await request(app).get('/me').set('Cookie', user.cookie));
    expectUnavailable(await request(app).get('/paid').set(authHeader(user.token)).set('Origin', 'https://getbrainlift.app'));
    expectUnavailable(await request(app).get('/decks').set(authHeader(user.token)));
    // Nor is a token the server cannot check declared invalid.
    expectUnavailable(await request(app).get('/me').set(authHeader('not-a-session')));

    // Handlers that would have said "not found", "unauthorized", "here is an empty list", or 500.
    expectUnavailable(await request(app).get('/public/not-found'));
    expectUnavailable(await request(app).get('/public/unauthorized'));
    expectUnavailable(await request(app).get('/public/empty-list'));
    expectUnavailable(await request(app).get('/public/try-catch'));
    expectUnavailable(await request(app).get('/public/throws'));

    // A request that never touched the database is answered normally…
    const untouched = await request(app).get('/public/no-database');
    expect(untouched.status).toBe(200);
    expect(untouched.body).toEqual({ ok: true });
    // …and a request with no credentials at all still gets its 401.
    const anonymous = await request(app).get('/me');
    expect([401, 503]).toContain(anonymous.status);
  });

  it('recovers on the same pool once the server is back, with data and sessions intact', async () => {
    const poolBefore = getPool();
    await server.start();
    await waitForDatabase();
    expect(getPool()).toBe(poolBefore);

    // Same data directory: what was committed before the outage is there, what was in flight is not.
    const { rows } = await query('SELECT body FROM outage_notes ORDER BY id');
    expect(rows.map((row) => row.body)).toEqual(['written before the outage']);

    // Plain SQL, the helper (including catalog lookups) and transactions all work again.
    const inserted = await db.from('outage_notes').insert({ body: 'written after the outage' }).select('body').single();
    expect(inserted.error).toBeNull();
    const embedded = await db.from('flashcard_decks').select('name, flashcards(id)').eq('user_id', user.id).single();
    expect(embedded.error).toBeNull();
    expect(embedded.data).toEqual({ name: 'Kept deck', flashcards: [] });
    expect((await db.rpc('outage_nap', { p_seconds: 0 })).data).toBe(1);
    const count = await withTransaction(async (tx) => {
      await tx.from('outage_notes').insert({ body: 'in a transaction' });
      return (await tx.query('SELECT count(*)::int AS n FROM outage_notes')).rows[0].n;
    });
    expect(count).toBe(3);
    expect(databaseStatus().ok).toBe(true);

    // The session that was valid before the outage is still valid: nobody was signed out.
    const me = await request(app).get('/me').set(authHeader(user.token));
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(user.id);
    const viaCookie = await request(app).get('/me').set('Cookie', user.cookie);
    expect(viaCookie.status).toBe(200);
    const decks = await request(app).get('/decks').set(authHeader(user.token));
    expect(decks.status).toBe(200);
    expect(decks.body.decks.map((deck) => deck.name)).toEqual(['Kept deck']);
    const notFound = await request(app).get('/public/not-found');
    expect(notFound.status).toBe(200);
    const badRequest = await request(app).get('/public/bad-request');
    expect(badRequest.status).toBe(400);
    const stillRejected = await request(app).get('/me').set(authHeader('not-a-session'));
    expect(stillRejected.status).toBe(401);
  });

  it('survives a second outage the same way', async () => {
    await server.stop();
    const down = await db.from('outage_notes').select('*');
    expect(down.error.code).toBe('SERVICE_UNAVAILABLE');
    const response = await request(app).get('/me').set(authHeader(user.token));
    expect(response.status).toBe(503);

    await server.start();
    await waitForDatabase();
    const up = await db.from('outage_notes').select('body').order('id');
    expect(up.error).toBeNull();
    expect(up.data).toHaveLength(3);
    expect((await request(app).get('/me').set(authHeader(user.token))).status).toBe(200);
  });

  it('never produced an unhandled rejection or an uncaught exception', async () => {
    await sleep(300); // let any late socket errors surface
    const described = strays.map((stray) => `${stray.kind}: ${(stray.reason || stray.error)?.message}`);
    expect(described).toEqual([]);
    // And if one had slipped through, the process guard would have classified it as survivable.
    expect(isConnectionError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isConnectionError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionError(new DbUnavailableError())).toBe(true);
    expect(isConnectionError(new TypeError('x is not a function'))).toBe(false);
  });
});
