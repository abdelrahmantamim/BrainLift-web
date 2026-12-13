/**
 * Offline sync over HTTP against a real PostgreSQL database: the real router
 * behind the real `requireAuth`, the real store on migration 0003, and the
 * real flashcard-session and quiz-attempt services.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // This file sends more requests per account than a device does in 15 minutes.
  process.env.SYNC_RATE_LIMIT_MAX = '100000';
});

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { closePool, configureDatabase, DbUnavailableError } from '../../db/index.js';
import { MIGRATIONS_DIR, migrate } from '../../db/migrate.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createTestUser } from '../helpers/auth.js';
import { requireAuth } from '../../middleware/auth.middleware.js';
import { sanitizeInput } from '../../middleware/xssProtection.middleware.js';
import { createSyncRouter } from '../../routes/sync.routes.js';
import { createServerSyncService } from '../../sync/index.js';
import { createPgStore } from '../../sync/pgStore.js';

let db;
let app;

const uid = () => crypto.randomUUID();
const T = (minutes = 0) => new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + minutes * 60_000).toISOString();
const sql = async (text, params) => (await db.pool.query(text, params)).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/sync', requireAuth, createSyncRouter());
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

/** One device of one user. `push` returns the results; `raw` the whole response. */
function device(user, name) {
  const headers = authHeader(user.token);
  const raw = (ops) => request(app).post('/api/sync/push').set(headers).send({ deviceId: `dev-${name}`, deviceLabel: name, ops });
  const push = async (ops) => {
    const response = await raw(ops);
    expect(response.status).toBe(200);
    return response.body.results;
  };
  const one = async (op) => (await push([op]))[0];
  return {
    raw,
    push,
    put: (entity, id, patch) => one({ opId: uid(), kind: 'put', entity, id, patch, at: T() }),
    patch: (entity, id, patch, base) => one({ opId: uid(), kind: 'patch', entity, id, patch, base, at: T() }),
    remove: (entity, id, base) => one({ opId: uid(), kind: 'delete', entity, id, base, at: T() }),
    resolve: (conflictId, choice) => one({ opId: uid(), kind: 'resolve', conflictId, choice, at: T() }),
    review: (cardId, at, schedule = {}) => one({
      opId: uid(), kind: 'review', id: cardId, quality: 4, at,
      schedule: { easeFactor: 2.6, interval: 3, repetitions: 1, nextDue: T(60 * 24 * 3), ...schedule },
    }),
  };
}

const get = (user, url) => request(app).get(url).set(authHeader(user.token));
async function pull(user, cursor = 0, limit) {
  const response = await get(user, `/api/sync/pull?cursor=${cursor}${limit ? `&limit=${limit}` : ''}`);
  expect(response.status).toBe(200);
  return response.body;
}
async function item(user, entity, id) {
  return (await pull(user)).changes.find((change) => change.entity === entity && change.id === id) || null;
}
async function history(user, query) {
  const response = await get(user, `/api/sync/history?${query}`);
  expect(response.status).toBe(200);
  return response.body.entries;
}

/** A deck with cards, made by the user's device "A". */
async function seedDeck(user, cards = [['Q1', 'A1']]) {
  const a = device(user, 'A');
  const deckId = uid();
  const cardIds = cards.map(() => uid());
  const results = await a.push([
    { opId: uid(), kind: 'put', entity: 'deck', id: deckId, patch: { name: 'Biology', category: 'science', tags: ['exam'] }, at: T() },
    ...cards.map(([question, answer], i) => ({
      opId: uid(), kind: 'put', entity: 'card', id: cardIds[i], patch: { deckId, question, answer, position: i + 1 }, at: T(),
    })),
  ]);
  expect(results.every((result) => result.status === 'applied')).toBe(true);
  return { deckId, cardIds };
}
const deckBase = (cards) => ({
  name: 'Biology',
  category: 'science',
  cards: Object.fromEntries(cards.map(([id, question, answer]) => [id, { question, answer }])),
});

describe('three devices edit the same card while offline', () => {
  async function threeWay(user) {
    const { deckId, cardIds } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2']]);
    const cardId = cardIds[0];
    const results = [];
    for (const name of ['A', 'B', 'C']) {
      results.push(await device(user, name).patch('card', cardId, { answer: `from ${name}` }, { answer: 'A1' }));
    }
    return { deckId, cardId, results, conflict: (await pull(user)).conflicts[0] };
  }

  it('keeps the first edit live and holds the other two in one conflict', async () => {
    const user = await createTestUser(db.pool);
    const { cardId, deckId, results, conflict } = await threeWay(user);
    expect(results.map((result) => result.status)).toEqual(['applied', 'conflict', 'conflict']);
    expect((await pull(user)).conflicts).toHaveLength(1);
    expect(conflict).toMatchObject({ entity: 'card', entityId: cardId, deckId, reason: 'edit_edit', fields: ['answer'] });
    expect(conflict.current).toMatchObject({ deleted: false, data: { question: 'Q1', answer: 'from A', deckId } });
    expect(conflict.candidates.map((c) => [c.deviceLabel, c.deleted, c.data.answer, c.data.question]))
      .toEqual([['B', false, 'from B', 'Q1'], ['C', false, 'from C', 'Q1']]);
    expect((await item(user, 'card', cardId)).data.answer).toBe('from A');
    expect(await sql('SELECT status FROM sync_conflicts WHERE user_id = $1', [user.id])).toEqual([{ status: 'open' }]);
  });

  it('resolve "current": the live card stays and both other copies go to history', async () => {
    const user = await createTestUser(db.pool);
    const { cardId, conflict } = await threeWay(user);
    const result = await device(user, 'B').resolve(conflict.id, 'current');
    expect(result.status).toBe('applied');
    expect((await item(user, 'card', cardId)).data.answer).toBe('from A');
    expect((await pull(user)).conflicts).toEqual([]);
    const entries = await history(user, `entity=card&entityId=${cardId}`);
    expect(entries.map((entry) => [entry.reason, entry.deviceLabel, entry.data.answer]).sort())
      .toEqual([['conflict_unchosen', 'B', 'from B'], ['conflict_unchosen', 'C', 'from C']]);
  });

  it('resolve with a candidate: it becomes the card, the old current and the other candidate go to history, and history can be restored', async () => {
    const user = await createTestUser(db.pool);
    const { cardId, deckId, conflict } = await threeWay(user);
    const before = (await pull(user)).cursor;
    const result = await device(user, 'A').resolve(conflict.id, conflict.candidates[1].id);
    expect(result).toMatchObject({ status: 'applied', record: { id: cardId, data: { answer: 'from C' } } });
    expect(result.record.version).toBeGreaterThan(before);
    expect((await pull(user)).conflicts).toEqual([]);

    const entries = await history(user, 'section=flashcards');
    expect(entries.map((entry) => entry.data.answer).sort()).toEqual(['from A', 'from B']);
    for (const entry of entries) expect(entry).toMatchObject({ entity: 'card', entityId: cardId, section: 'flashcards', reason: 'conflict_unchosen' });

    // A second, different resolution arrives from another device: nothing changes.
    expect((await device(user, 'B').resolve(conflict.id, conflict.candidates[0].id)).status).toBe('noop');
    expect((await item(user, 'card', cardId)).data.answer).toBe('from C');

    const fromB = entries.find((entry) => entry.data.answer === 'from B');
    const restored = await request(app).post(`/api/sync/history/${fromB.id}/restore`).set(authHeader(user.token));
    expect(restored.status).toBe(200);
    expect(restored.body.records).toHaveLength(1);
    expect(restored.body.records[0]).toMatchObject({ entity: 'card', deleted: false, data: { deckId, question: 'Q1', answer: 'from B' } });
    expect(restored.body.records[0].id).not.toBe(cardId);
    const cards = (await pull(user)).changes.filter((change) => change.entity === 'card' && !change.deleted);
    expect(cards.map((card) => card.data.answer).sort()).toEqual(['A2', 'from B', 'from C']);
  });

  it('resolve "all": every copy becomes a card of its own, next to the original', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, conflict } = await threeWay(user);
    const result = await device(user, 'C').resolve(conflict.id, 'all');
    expect(result.status).toBe('applied');
    const cards = (await pull(user)).changes
      .filter((change) => change.entity === 'card' && change.data.deckId === deckId)
      .sort((x, y) => x.data.position - y.data.position);
    expect(cards.map((card) => card.data.answer)).toEqual(['from A', 'from B', 'from C', 'A2']);
    expect((await pull(user)).conflicts).toEqual([]);
    expect(await sql('SELECT status, resolution FROM sync_conflicts WHERE user_id = $1', [user.id]))
      .toEqual([{ status: 'resolved', resolution: 'all' }]);
  });
});

describe('edit against delete', () => {
  const seen = { question: 'Q1', answer: 'A1', citation: null };

  it('the edit arrives first: the card stays, "deleted" is offered as the other copy, and choosing it deletes', async () => {
    const user = await createTestUser(db.pool);
    const { cardIds: [cardId] } = await seedDeck(user);
    await device(user, 'B').patch('card', cardId, { answer: 'edited' }, { answer: 'A1' });
    const result = await device(user, 'A').remove('card', cardId, seen);
    expect(result.status).toBe('conflict');
    expect(result.conflict).toMatchObject({ reason: 'edit_delete', current: { deleted: false } });
    expect(result.conflict.candidates).toMatchObject([{ deleted: true, deviceLabel: 'A' }]);
    expect(await item(user, 'card', cardId)).toMatchObject({ deleted: false, data: { answer: 'edited' } });

    await device(user, 'B').resolve(result.conflict.id, result.conflict.candidates[0].id);
    expect(await item(user, 'card', cardId)).toMatchObject({ deleted: true, data: { answer: 'edited' } });
    expect(await sql('SELECT 1 FROM flashcards WHERE id = $1', [cardId])).toEqual([]);
  });

  it('the delete arrives first: the card stays deleted, the edit is offered, and choosing it brings the card back', async () => {
    const user = await createTestUser(db.pool);
    const { cardIds: [cardId] } = await seedDeck(user);
    await device(user, 'B').review(cardId, T(5), { interval: 6, repetitions: 2 });
    expect((await device(user, 'A').remove('card', cardId, seen)).status).toBe('applied');
    const result = await device(user, 'B').patch('card', cardId, { answer: 'edited' }, { answer: 'A1' });
    expect(result.status).toBe('conflict');
    expect(result.conflict).toMatchObject({ reason: 'delete_edit', current: { deleted: true, deviceLabel: 'A' } });
    expect(result.conflict.candidates[0]).toMatchObject({ deleted: false, data: { question: 'Q1', answer: 'edited' } });
    expect(await item(user, 'card', cardId)).toMatchObject({ deleted: true });

    await device(user, 'A').resolve(result.conflict.id, result.conflict.candidates[0].id);
    // Back with the edit, and with the schedule it had when it was deleted.
    expect(await item(user, 'card', cardId)).toMatchObject({
      deleted: false,
      data: { question: 'Q1', answer: 'edited', interval: 6, repetitions: 2, lastReviewed: T(5) },
    });
    expect(await sql('SELECT 1 FROM sync_trash WHERE id = $1', [cardId])).toEqual([]);
  });

  it('a deck is not deleted when one of its cards changed since the deleting device saw it', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds: [cardId] } = await seedDeck(user);
    await device(user, 'B').patch('card', cardId, { answer: 'edited' }, { answer: 'A1' });
    const result = await device(user, 'A').remove('deck', deckId, deckBase([[cardId, 'Q1', 'A1']]));
    expect(result.status).toBe('conflict');
    expect(await item(user, 'deck', deckId)).toMatchObject({ deleted: false });
    expect(await item(user, 'card', cardId)).toMatchObject({ deleted: false, data: { answer: 'edited' } });
  });
});

describe('a card changed under a deleted deck', () => {
  it('brings the deck and its cards back, applies the edit, and records the deletion as a conflict on the deck', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2']]);
    const removed = await device(user, 'A').remove('deck', deckId, deckBase([[cardIds[0], 'Q1', 'A1'], [cardIds[1], 'Q2', 'A2']]));
    expect(removed.status).toBe('applied');
    expect(removed.records.map((record) => [record.entity, record.deleted])).toEqual([['card', true], ['card', true], ['deck', true]]);
    expect(await sql('SELECT with_deck, deleted_by_label FROM sync_trash WHERE user_id = $1 AND entity = $2', [user.id, 'card']))
      .toEqual([{ with_deck: true, deleted_by_label: 'A' }, { with_deck: true, deleted_by_label: 'A' }]);

    const result = await device(user, 'B').patch('card', cardIds[0], { answer: 'edited offline' }, { answer: 'A1' });
    expect(result.status).toBe('applied');
    expect(await item(user, 'deck', deckId)).toMatchObject({ deleted: false, data: { name: 'Biology', tags: ['exam'] } });
    expect(await item(user, 'card', cardIds[0])).toMatchObject({ deleted: false, data: { answer: 'edited offline' } });
    expect(await item(user, 'card', cardIds[1])).toMatchObject({ deleted: false, data: { answer: 'A2' } });
    const { conflicts } = await pull(user);
    expect(conflicts).toMatchObject([{ entity: 'deck', entityId: deckId, reason: 'parent_deleted', current: { deleted: false } }]);
    expect(conflicts[0].candidates).toMatchObject([{ deleted: true, deviceLabel: 'A' }]);
    expect(await sql('SELECT 1 FROM sync_trash WHERE user_id = $1', [user.id])).toEqual([]);

    // The student confirms the deletion after all.
    await device(user, 'A').resolve(conflicts[0].id, conflicts[0].candidates[0].id);
    expect(await item(user, 'deck', deckId)).toMatchObject({ deleted: true });
    expect(await item(user, 'card', cardIds[0])).toMatchObject({ deleted: true, data: { answer: 'edited offline' } });
  });

  it('a card created offline in a deck that was deleted meanwhile is not lost', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds: [cardId] } = await seedDeck(user);
    await device(user, 'A').remove('deck', deckId, deckBase([[cardId, 'Q1', 'A1']]));
    const added = uid();
    const result = await device(user, 'B').put('card', added, { deckId, question: 'New', answer: 'Card' });
    expect(result.status).toBe('applied');
    expect(result.conflict).toMatchObject({ entity: 'deck', reason: 'parent_deleted' });
    expect(await item(user, 'card', added)).toMatchObject({ deleted: false, data: { question: 'New', position: 2 } });
    expect(await item(user, 'deck', deckId)).toMatchObject({ deleted: false });
  });
});

describe('duplicate and concurrent pushes', () => {
  it('the same batch sent twice at the same moment is applied once', async () => {
    const user = await createTestUser(db.pool);
    const a = device(user, 'A');
    const deckId = uid();
    const ops = [
      { opId: uid(), kind: 'put', entity: 'deck', id: deckId, patch: { name: 'Once' }, at: T() },
      ...Array.from({ length: 20 }, (_, i) => ({
        opId: uid(), kind: 'put', entity: 'card', id: uid(), patch: { deckId, question: `q${i}`, answer: 'a' }, at: T(),
      })),
    ];
    const [one, two] = await Promise.all([a.push(ops), a.push(ops)]);
    for (let i = 0; i < ops.length; i += 1) {
      expect([one[i].status, two[i].status].sort()).toEqual(['applied', 'duplicate']);
    }
    const { changes, cursor } = await pull(user);
    expect(changes).toHaveLength(21);
    expect(changes.map((change) => change.version)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(cursor).toBe(21);
    const positions = changes.filter((change) => change.entity === 'card').map((change) => change.data.position).sort((x, y) => x - y);
    expect(positions).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await sql('SELECT count(*)::int AS n FROM sync_ops WHERE user_id = $1', [user.id])).toEqual([{ n: 21 }]);

    // …and once more, later: every answer is `duplicate` and nothing moves.
    const again = await a.push(ops);
    expect(again.every((result) => result.status === 'duplicate' && result.originalStatus === 'applied')).toBe(true);
    expect((await pull(user)).cursor).toBe(21);
  });

  it('two devices pushing conflicting edits at the same moment produce one live copy and one candidate', async () => {
    const user = await createTestUser(db.pool);
    const { cardIds: [cardId] } = await seedDeck(user);
    const results = await Promise.all(['B', 'C', 'D', 'E'].map(
      (name) => device(user, name).patch('card', cardId, { answer: `from ${name}` }, { answer: 'A1' }),
    ));
    expect(results.map((result) => result.status).sort()).toEqual(['applied', 'conflict', 'conflict', 'conflict']);
    const { conflicts, changes } = await pull(user);
    expect(conflicts).toHaveLength(1);
    const copies = [conflicts[0].current.data.answer, ...conflicts[0].candidates.map((candidate) => candidate.data.answer)];
    expect(copies.sort()).toEqual(['from B', 'from C', 'from D', 'from E']);
    expect(new Set(conflicts[0].candidates.map((candidate) => candidate.deviceId)).size).toBe(3);
    expect(changes.find((change) => change.id === cardId).data.answer).toBe(conflicts[0].current.data.answer);
    expect(await sql('SELECT count(*)::int AS n FROM sync_conflicts WHERE user_id = $1', [user.id])).toEqual([{ n: 1 }]);
  });

  it('two devices pushing large batches at the same moment never share a version', async () => {
    const user = await createTestUser(db.pool);
    const { deckId } = await seedDeck(user, []);
    const batch = (name) => Array.from({ length: 40 }, (_, i) => ({
      opId: uid(), kind: 'put', entity: 'card', id: uid(), patch: { deckId, question: `${name}${i}`, answer: 'a' }, at: T(),
    }));
    const [b, c] = await Promise.all([device(user, 'B').push(batch('b')), device(user, 'C').push(batch('c'))]);
    expect([...b, ...c].every((result) => result.status === 'applied')).toBe(true);
    const versions = [...b, ...c].map((result) => result.record.version).sort((x, y) => x - y);
    expect(versions).toEqual(Array.from({ length: 80 }, (_, i) => i + 2));

    // Paging through it with a small limit sees every card exactly once.
    const seenIds = new Set();
    let cursor = 0;
    let page;
    do {
      page = await pull(user, cursor, 7);
      expect(page.changes.every((change) => change.version > cursor)).toBe(true);
      for (const change of page.changes) seenIds.add(change.id);
      cursor = page.cursor;
    } while (page.hasMore);
    expect(seenIds.size).toBe(81);
  });

  it('one bad operation does not stop the rest of the batch', async () => {
    const user = await createTestUser(db.pool);
    const deckId = uid();
    const results = await device(user, 'A').push([
      { opId: uid(), kind: 'put', entity: 'deck', id: uid(), patch: { name: 7 } },
      'not an operation',
      { opId: uid(), kind: 'patch', entity: 'card', id: uid(), patch: { answer: 'ghost' }, base: { answer: 'x' } },
      { opId: uid(), kind: 'put', entity: 'deck', id: deckId, patch: { name: 'Survivor' }, at: T() },
    ]);
    expect(results.map((result) => [result.status, result.error?.code])).toEqual([
      ['rejected', 'VALIDATION'], ['rejected', 'VALIDATION'], ['rejected', 'NOT_FOUND'], ['applied', undefined],
    ]);
    expect(await item(user, 'deck', deckId)).toMatchObject({ data: { name: 'Survivor' } });
  });

  it('stores text exactly as it was typed', async () => {
    const user = await createTestUser(db.pool);
    const { deckId } = await seedDeck(user, []);
    const cardId = uid();
    const question = 'if (a<b && c>d) { return "<div>" } — 数学 ½ 🧪\n\ttabbed';
    await device(user, 'A').put('card', cardId, { deckId, question, answer: "O'Brien & <b>sons</b>" });
    expect((await item(user, 'card', cardId)).data).toMatchObject({ question, answer: "O'Brien & <b>sons</b>" });
  });
});

describe('changes made by the older endpoints (plain SQL on the tables)', () => {
  it('get versions, and show up in the next pull', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds: [cardId] } = await seedDeck(user);
    const before = await pull(user);

    await sql('UPDATE flashcards SET answer = $1 WHERE id = $2', ['changed over REST', cardId]);
    const [inserted] = await sql(
      'INSERT INTO flashcards (deck_id, question, answer) VALUES ($1, $2, $3) RETURNING id, user_id, position, sync_version',
      [deckId, 'REST question', 'REST answer'],
    );
    expect(inserted).toMatchObject({ user_id: user.id, position: 2 });
    const [quiz] = await sql(
      `INSERT INTO quizzes (user_id, title, questions, question_count) VALUES ($1, 'REST quiz', $2::jsonb, 1) RETURNING id`,
      [user.id, JSON.stringify([{ question: 'No id?', options: ['a', 'b'], correctAnswer: 0 }])],
    );

    const after = await pull(user, before.cursor);
    expect(after.changes.map((change) => [change.entity, change.id])).toEqual([['card', cardId], ['card', inserted.id], ['quiz', quiz.id]]);
    expect(after.changes.map((change) => change.version)).toEqual([before.cursor + 1, before.cursor + 2, before.cursor + 3]);
    expect(after.changes[0].data.answer).toBe('changed over REST');
    expect(after.changes[1].data).toMatchObject({ deckId, question: 'REST question', position: 2, easeFactor: 2.5 });
    // A question stored without an id gets a stable one.
    expect(after.changes[2].data).toMatchObject({ title: 'REST quiz', questions: [{ id: '1', question: 'No id?' }], stats: { attempts: 0 } });
  });

  it('a sync edit that had not seen the REST change conflicts with it instead of overwriting it', async () => {
    const user = await createTestUser(db.pool);
    const { cardIds: [cardId] } = await seedDeck(user);
    await sql('UPDATE flashcards SET answer = $1 WHERE id = $2', ['changed over REST', cardId]);
    const result = await device(user, 'B').patch('card', cardId, { answer: 'from B' }, { answer: 'A1' });
    expect(result.status).toBe('conflict');
    expect(result.conflict.current).toMatchObject({ deviceId: null, data: { answer: 'changed over REST' } });
    expect((await item(user, 'card', cardId)).data.answer).toBe('changed over REST');

    // The REST side then changes the card to what B wanted: nothing is left to decide.
    await sql('UPDATE flashcards SET answer = $1 WHERE id = $2', ['from B', cardId]);
    expect((await pull(user)).conflicts).toEqual([]);
  });

  it('deletes leave tombstones, and a deck deleted with its cards comes back with them', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2'], ['Q3', 'A3']]);
    const before = await pull(user);

    await sql('DELETE FROM flashcards WHERE id = $1', [cardIds[2]]);
    const single = await pull(user, before.cursor);
    expect(single.changes).toMatchObject([{ entity: 'card', id: cardIds[2], deleted: true, data: { question: 'Q3', answer: 'A3', deckId } }]);

    // That card was deleted on its own, some time ago (see the next test for "moments before the deck").
    await sql("UPDATE sync_trash SET deleted_at = deleted_at - interval '1 hour' WHERE id = $1", [cardIds[2]]);

    // One statement; the cards go by ON DELETE CASCADE.
    await sql('DELETE FROM flashcard_decks WHERE id = $1', [deckId]);
    const gone = await pull(user, single.cursor);
    expect(gone.changes.map((change) => [change.entity, change.deleted]).sort()).toEqual([['card', true], ['card', true], ['deck', true]]);
    expect(new Set(gone.changes.map((change) => change.version)).size).toBe(3);
    expect(gone.changes.every((change) => change.version > single.cursor)).toBe(true);
    const entries = await history(user, 'section=flashcards');
    expect(entries.filter((entry) => entry.reason === 'deleted')).toHaveLength(4);

    // A device that was offline edits one of the cards: deck and its two cards return, the third stays deleted.
    const result = await device(user, 'B').patch('card', cardIds[0], { answer: 'still wanted' }, { answer: 'A1' });
    expect(result.status).toBe('applied');
    const now = await pull(user);
    const state = Object.fromEntries(now.changes.map((change) => [change.id, change.deleted]));
    expect(state).toMatchObject({ [deckId]: false, [cardIds[0]]: false, [cardIds[1]]: false, [cardIds[2]]: true });
    expect(now.conflicts).toMatchObject([{ entity: 'deck', reason: 'parent_deleted' }]);
    expect(now.conflicts[0].candidates[0]).toMatchObject({ deleted: true, deviceId: null });
  });

  it('the REST way of deleting a deck (cards first, then the deck) is still "deleted together"', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2']]);
    await sql('DELETE FROM flashcards WHERE deck_id = $1', [deckId]);
    await sql('DELETE FROM flashcard_decks WHERE id = $1', [deckId]);
    await device(user, 'B').put('card', uid(), { deckId, question: 'New', answer: 'Card' });
    const state = Object.fromEntries((await pull(user)).changes.map((change) => [change.id, change.deleted]));
    expect(state).toMatchObject({ [deckId]: false, [cardIds[0]]: false, [cardIds[1]]: false });
  });

  it('a recorded quiz attempt changes the quiz every device sees', async () => {
    const user = await createTestUser(db.pool);
    const quizId = uid();
    await device(user, 'A').put('quiz', quizId, {
      title: 'Cells',
      questions: [{ id: 'q1', question: 'One?', options: ['a', 'b'], correctAnswer: 0 }],
    });
    const before = await pull(user);
    await sql(
      'INSERT INTO quiz_attempts (quiz_id, user_id, score, total_questions, completed_at) VALUES ($1, $2, 80, 1, $3)',
      [quizId, user.id, T(30)],
    );
    const after = await pull(user, before.cursor);
    expect(after.changes).toMatchObject([{ entity: 'quiz', id: quizId, data: { stats: { attempts: 1, bestScore: 80, lastAttempt: T(30) } } }]);

    // Deleting the quiz keeps its attempts with it; restoring it brings them back.
    await device(user, 'A').remove('quiz', quizId, { title: 'Cells', description: null, category: null, difficulty: null, questions: after.changes[0].data.questions });
    expect(await sql('SELECT 1 FROM quiz_attempts WHERE quiz_id = $1', [quizId])).toEqual([]);
    await device(user, 'A').put('quiz', quizId, { title: 'Cells', questions: after.changes[0].data.questions });
    expect((await item(user, 'quiz', quizId)).data.stats).toEqual({ attempts: 1, bestScore: 80, lastAttempt: T(30) });
  });
});

describe('study events', () => {
  it('a finished flashcard session is recorded once however often it is sent', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2']]);
    const a = device(user, 'A');
    const op = { opId: uid(), kind: 'flashcard_session', id: uid(), deckId, cardIds, correctAnswers: 2, startTime: T(0), endTime: T(10), at: T(10) };
    const [first] = await a.push([op]);
    const [second] = await a.push([op]);
    const [third] = await a.push([{ ...op, opId: uid() }]);
    expect([first.status, second.status, third.status]).toEqual(['applied', 'duplicate', 'noop']);
    const sessions = await sql(
      `SELECT count(*)::int AS n FROM user_study_sessions WHERE user_id = $1 AND metadata->>'completionId' = $2`,
      [user.id, op.id],
    );
    expect(sessions).toEqual([{ n: 1 }]);
    const [{ total_xp: xp }] = await sql('SELECT total_xp FROM profiles WHERE id = $1', [user.id]);
    await a.push([{ ...op, opId: uid() }]);
    expect((await sql('SELECT total_xp FROM profiles WHERE id = $1', [user.id]))[0].total_xp).toBe(xp);
    // The session moved the deck's lastReviewed, which reaches other devices as a deck change.
    expect((await item(user, 'deck', deckId)).data.lastReviewed).toBe(T(10));
  });

  it('a quiz attempt is recorded once and updates the stats in the same answer', async () => {
    const user = await createTestUser(db.pool);
    const quizId = uid();
    const questions = [
      { id: 'q1', question: 'One?', options: ['a', 'b'], correctAnswer: 0 },
      { id: 'q2', question: 'Two?', options: ['a', 'b'], correctAnswer: 1 },
    ];
    const a = device(user, 'A');
    await a.put('quiz', quizId, { title: 'Cells', questions });
    const op = {
      opId: uid(), kind: 'quiz_attempt', id: uid(), quizId, score: 100, totalQuestions: 2, timeSpent: 42, startTime: T(0), endTime: T(3), at: T(3),
      answers: [{ questionId: 'q1', selectedOption: 0, isCorrect: true }, { questionId: 'q2', selectedOption: 1, isCorrect: true }],
    };
    const [first] = await a.push([op]);
    const [second] = await a.push([op]);
    const [third] = await a.push([{ ...op, opId: uid() }]);
    expect([first.status, second.status, third.status]).toEqual(['applied', 'duplicate', 'noop']);
    expect(first.record).toMatchObject({ entity: 'quiz', id: quizId, data: { stats: { attempts: 1, bestScore: 100, lastAttempt: T(3) } } });
    expect(await sql('SELECT count(*)::int AS n FROM quiz_attempts WHERE quiz_id = $1', [quizId])).toEqual([{ n: 1 }]);
    expect((await item(user, 'quiz', quizId)).version).toBe(first.record.version);
  });

  it('an event for a deck or quiz that is gone is rejected, not dropped silently', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds } = await seedDeck(user);
    await device(user, 'A').remove('deck', deckId, deckBase([[cardIds[0], 'Q1', 'A1']]));
    const results = await device(user, 'B').push([
      { opId: uid(), kind: 'flashcard_session', id: uid(), deckId, cardIds, correctAnswers: 1, startTime: T(0), endTime: T(5), at: T(5) },
      { opId: uid(), kind: 'quiz_attempt', id: uid(), quizId: uid(), score: 50, totalQuestions: 2, answers: [], timeSpent: 5, at: T(5) },
    ]);
    expect(results.map((result) => [result.status, result.error.code])).toEqual([['rejected', 'NOT_FOUND'], ['rejected', 'NOT_FOUND']]);
  });

  it('reviews set the schedule by review time, and every one of them is kept', async () => {
    const user = await createTestUser(db.pool);
    const { cardIds: [cardId], deckId } = await seedDeck(user);
    const late = await device(user, 'B').review(cardId, T(30), { interval: 6, repetitions: 2 });
    const early = await device(user, 'C').review(cardId, T(10), { interval: 1, repetitions: 1 });
    expect([late.status, early.status]).toEqual(['applied', 'merged']);
    expect((await item(user, 'card', cardId)).data).toMatchObject({ interval: 6, repetitions: 2, lastReviewed: T(30) });
    expect((await item(user, 'deck', deckId)).data.lastReviewed).toBe(T(30));
    const log = await sql('SELECT quality, device_id, schedule FROM flashcard_review_log WHERE user_id = $1 ORDER BY reviewed_at', [user.id]);
    expect(log).toMatchObject([{ device_id: 'dev-C', schedule: { interval: 1 } }, { device_id: 'dev-B', schedule: { interval: 6 } }]);
  });
});

describe('accounts are isolated', () => {
  it('nothing of one account can be read, changed, resolved or restored from another', async () => {
    const owner = await createTestUser(db.pool);
    const intruder = await createTestUser(db.pool);
    const { deckId, cardIds: [cardId] } = await seedDeck(owner);
    const quizId = uid();
    await device(owner, 'A').put('quiz', quizId, { title: 'Private quiz', questions: [] });
    await device(owner, 'A').patch('card', cardId, { answer: 'from A' }, { answer: 'A1' });
    const conflictOp = { opId: uid(), kind: 'patch', entity: 'card', id: cardId, patch: { answer: 'from B' }, base: { answer: 'A1' }, at: T() };
    const [{ conflict }] = await device(owner, 'B').push([conflictOp]);
    const spare = uid();
    await device(owner, 'A').put('card', spare, { deckId, question: 'Spare', answer: 'Card' });
    await device(owner, 'A').remove('card', spare, { question: 'Spare', answer: 'Card', citation: null });

    const x = device(intruder, 'X');
    const results = await x.push([
      { opId: uid(), kind: 'put', entity: 'deck', id: deckId, patch: { name: 'mine now' }, at: T() },
      { opId: uid(), kind: 'patch', entity: 'deck', id: deckId, patch: { name: 'mine now' }, base: { name: 'Biology' }, at: T() },
      { opId: uid(), kind: 'delete', entity: 'deck', id: deckId, base: { name: 'Biology', category: 'science', cards: {} }, at: T() },
      { opId: uid(), kind: 'patch', entity: 'card', id: cardId, patch: { answer: 'x' }, base: { answer: 'from A' }, at: T() },
      { opId: uid(), kind: 'delete', entity: 'quiz', id: quizId, base: {}, at: T() },
      { opId: uid(), kind: 'put', entity: 'card', id: uid(), patch: { deckId, question: 'q', answer: 'a' }, at: T() },
      { opId: uid(), kind: 'put', entity: 'card', id: spare, patch: { deckId: uid(), question: 'q', answer: 'a' }, at: T() },
      { opId: uid(), kind: 'review', id: cardId, quality: 5, at: T(9), schedule: { easeFactor: 2.5, interval: 9, repetitions: 9, nextDue: T(99) } },
      { opId: uid(), kind: 'flashcard_session', id: uid(), deckId, cardIds: [cardId], correctAnswers: 1, startTime: T(0), endTime: T(5), at: T(5) },
      { opId: uid(), kind: 'quiz_attempt', id: uid(), quizId, score: 100, totalQuestions: 1, answers: [], timeSpent: 5, at: T(5) },
    ]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect(JSON.stringify(result)).not.toMatch(/Biology|Private|Spare|from A|from B|Q1/);
    }
    expect(results.slice(0, 6).every((result) => result.error.code === 'FORBIDDEN')).toBe(true);
    expect(results[7].error.code).toBe('FORBIDDEN');
    expect(results[8].error.code).toBe('FORBIDDEN');
    expect(results[9].error.code).toBe('FORBIDDEN');

    // Conflicts and op results are per account too.
    expect((await x.resolve(conflict.id, 'current')).status).toBe('noop');
    const [replayed] = await x.push([conflictOp]);
    expect(replayed.status).toBe('rejected');
    expect((await pull(owner)).conflicts).toHaveLength(1);

    expect(await pull(intruder)).toMatchObject({ changes: [], conflicts: [], cursor: 0, hasMore: false });
    expect(await history(intruder, 'section=flashcards')).toEqual([]);
    expect(await history(intruder, `entity=card&entityId=${cardId}`)).toEqual([]);
    const [entry] = await history(owner, `entity=card&entityId=${spare}`);
    expect(entry).toMatchObject({ reason: 'deleted', data: { question: 'Spare' } });
    const stolen = await request(app).post(`/api/sync/history/${entry.id}/restore`).set(authHeader(intruder.token));
    expect(stolen.status).toBe(404);
    expect(JSON.stringify(stolen.body)).not.toMatch(/Spare/);

    // And the owner's data is exactly as it was.
    expect((await item(owner, 'deck', deckId)).data.name).toBe('Biology');
    expect((await item(owner, 'card', cardId)).data).toMatchObject({ answer: 'from A', repetitions: 0 });
    expect((await item(owner, 'quiz', quizId)).data.stats.attempts).toBe(0);
    expect(await sql('SELECT count(*)::int AS n FROM flashcard_review_log WHERE user_id = $1', [intruder.id])).toEqual([{ n: 0 }]);
  });

  it('a deck cannot point at another account\'s file', async () => {
    const owner = await createTestUser(db.pool);
    const other = await createTestUser(db.pool);
    const [file] = await sql(`INSERT INTO files (user_id, name) VALUES ($1, 'notes.pdf') RETURNING id`, [owner.id]);
    const theirs = uid();
    const mine = uid();
    await device(other, 'X').put('deck', theirs, { name: 'Borrowed', fileId: file.id, fileName: 'notes.pdf' });
    await device(owner, 'A').put('deck', mine, { name: 'Own', fileId: file.id, fileName: 'notes.pdf' });
    expect((await item(other, 'deck', theirs)).data.fileId).toBeNull();
    expect((await item(owner, 'deck', mine)).data.fileId).toBe(file.id);
  });

  it('deleting an account removes everything sync kept for it', async () => {
    const user = await createTestUser(db.pool);
    const { deckId, cardIds: [cardId] } = await seedDeck(user, [['Q1', 'A1'], ['Q2', 'A2']]);
    const quizId = uid();
    const a = device(user, 'A');
    await a.put('quiz', quizId, { title: 'Cells', questions: [] });
    await a.push([{ opId: uid(), kind: 'quiz_attempt', id: uid(), quizId, score: 0, totalQuestions: 0, answers: [], timeSpent: 1, startTime: T(0), endTime: T(1), at: T(1) }]);
    await a.patch('card', cardId, { answer: 'from A' }, { answer: 'A1' });
    await device(user, 'B').patch('card', cardId, { answer: 'from B' }, { answer: 'A1' });
    await a.review(cardId, T(5));
    await a.remove('quiz', quizId, { title: 'Cells', description: null, category: null, difficulty: null, questions: [] });

    await sql('DELETE FROM profiles WHERE id = $1', [user.id]);
    for (const table of ['sync_counters', 'sync_trash', 'sync_ops', 'sync_conflicts', 'sync_history', 'flashcard_review_log', 'flashcard_decks', 'flashcards', 'quizzes']) {
      expect(await sql(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [user.id])).toEqual([{ n: 0 }]);
    }
    expect(await sql('SELECT 1 FROM flashcard_decks WHERE id = $1', [deckId])).toEqual([]);
  });
});

describe('the HTTP contract', () => {
  it('requires a signed-in user', async () => {
    expect((await request(app).get('/api/sync/pull')).status).toBe(401);
    expect((await request(app).post('/api/sync/push').send({ deviceId: 'x', ops: [] })).status).toBe(401);
  });

  it('refuses malformed requests with the app error envelope', async () => {
    const user = await createTestUser(db.pool);
    const headers = authHeader(user.token);
    const tooMany = Array.from({ length: 101 }, () => ({ opId: uid(), kind: 'put', entity: 'deck', id: uid(), patch: { name: 'x' } }));
    const over = await request(app).post('/api/sync/push').set(headers).send({ deviceId: 'd', ops: tooMany });
    expect(over.status).toBe(400);
    expect(over.body).toEqual({ error: { message: expect.any(String), code: 'TOO_MANY_OPS' } });
    expect((await pull(user)).changes).toEqual([]);

    const exactly = await request(app).post('/api/sync/push').set(headers).send({ deviceId: 'd', ops: tooMany.slice(0, 100) });
    expect(exactly.status).toBe(200);
    expect(exactly.body.results).toHaveLength(100);

    for (const body of [{}, { ops: [] }, { deviceId: '', ops: [] }, { deviceId: 'd', ops: 'nope' }, { deviceId: 'd' }]) {
      const response = await request(app).post('/api/sync/push').set(headers).send(body);
      expect(response.status).toBe(400);
      expect(response.body.error).toMatchObject({ code: 'VALIDATION', message: expect.any(String) });
    }
    for (const url of ['/api/sync/pull?cursor=abc', '/api/sync/pull?cursor=-1', '/api/sync/pull?limit=0', '/api/sync/history', '/api/sync/history?section=files', '/api/sync/history?entity=card&entityId=nope']) {
      const response = await request(app).get(url).set(headers);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION');
    }
    expect((await request(app).post('/api/sync/history/nope/restore').set(headers)).status).toBe(400);
    expect((await request(app).post(`/api/sync/history/${uid()}/restore`).set(headers)).status).toBe(404);
    // A limit above the maximum is lowered, not refused.
    expect((await get(user, '/api/sync/pull?limit=100000')).status).toBe(200);
  });

  it('is not affected by the server-wide HTML stripping of request bodies', async () => {
    // The same three steps as server.js: keep the parsed body, sanitize, route.
    const full = express();
    full.use(express.json());
    full.use('/api/sync', (req, res, next) => { req.syncBody = req.body; next(); });
    full.use(sanitizeInput);
    full.use('/api/sync', requireAuth, createSyncRouter());
    const user = await createTestUser(db.pool);
    const deckId = uid();
    const cardId = uid();
    const question = 'When is a<b && c>d? <script>alert(1)</script> & "quotes"';
    const response = await request(full).post('/api/sync/push').set(authHeader(user.token)).send({
      deviceId: 'dev-A',
      deviceLabel: 'A <laptop>',
      ops: [
        { opId: uid(), kind: 'put', entity: 'deck', id: deckId, patch: { name: 'C < C++', tags: ['<tag>'] }, at: T() },
        { opId: uid(), kind: 'put', entity: 'card', id: cardId, patch: { deckId, question, answer: '<b>bold</b>' }, at: T() },
      ],
    });
    expect(response.body.results.map((result) => result.status)).toEqual(['applied', 'applied']);
    expect((await item(user, 'deck', deckId)).data).toMatchObject({ name: 'C < C++', tags: ['<tag>'] });
    expect((await item(user, 'card', cardId)).data).toMatchObject({ question, answer: '<b>bold</b>' });
    // A base that went through the stripper would no longer equal the stored text, and every edit would conflict.
    const edit = await request(full).post('/api/sync/push').set(authHeader(user.token)).send({
      deviceId: 'dev-B',
      ops: [{ opId: uid(), kind: 'patch', entity: 'card', id: cardId, patch: { answer: '<i>italic</i>' }, base: { answer: '<b>bold</b>' }, at: T() }],
    });
    expect(edit.body.results[0].status).toBe('applied');
  });

  it('answers 503 with Retry-After when the database is unreachable, for every endpoint', async () => {
    const user = await createTestUser(db.pool);
    const down = async () => { throw new DbUnavailableError(); };
    const outage = express();
    outage.use(express.json());
    outage.use('/api/sync', requireAuth, createSyncRouter({
      service: createServerSyncService({ store: createPgStore({ query: down, withTransaction: down }) }),
    }));
    const headers = authHeader(user.token);
    const op = { opId: uid(), kind: 'put', entity: 'deck', id: uid(), patch: { name: 'x' }, at: T() };
    const responses = [
      await request(outage).post('/api/sync/push').set(headers).send({ deviceId: 'd', ops: [op] }),
      await request(outage).get('/api/sync/pull').set(headers),
      await request(outage).get('/api/sync/history?section=quizzes').set(headers),
      await request(outage).post(`/api/sync/history/${uid()}/restore`).set(headers),
    ];
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('5');
      expect(response.body).toEqual({
        error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true },
      });
    }
    // Nothing was half-applied: the same op goes through once the database is back.
    expect((await device(user, 'd').push([op]))[0].status).toBe('applied');
  });
});

describe('migration 0003 on a database that already has study data', () => {
  it('numbers existing rows per user, orders cards, and can be run again without changing anything', async () => {
    const legacy = await createTestDatabase({ migrated: false });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainlift-sync-migrations-'));
    const client = new pg.Client({ connectionString: legacy.url });
    try {
      for (const name of await fs.readdir(MIGRATIONS_DIR)) {
        if (/^000[12]_/.test(name)) await fs.copyFile(path.join(MIGRATIONS_DIR, name), path.join(dir, name));
      }
      await migrate({ connectionString: legacy.url, dir });
      const one = await createTestUser(legacy.pool);
      const two = await createTestUser(legacy.pool);
      const rows = async (text, params) => (await legacy.pool.query(text, params)).rows;
      const [deck] = await rows(`INSERT INTO flashcard_decks (user_id, name, created_at) VALUES ($1, 'Old deck', '2024-01-01') RETURNING id`, [one.id]);
      for (let i = 0; i < 5; i += 1) {
        await rows(
          `INSERT INTO flashcards (deck_id, question, answer, created_at) VALUES ($1, $2, 'a', $3::timestamptz)`,
          [deck.id, `q${i}`, `2024-01-0${5 - i}`],
        );
      }
      await rows(`INSERT INTO quizzes (user_id, title, created_at) VALUES ($1, 'Old quiz', '2024-02-01')`, [one.id]);
      await rows(`INSERT INTO quizzes (user_id, title) VALUES ($1, 'Other user quiz')`, [two.id]);

      const migration = await fs.readFile(path.join(MIGRATIONS_DIR, '0003_sync.sql'), 'utf8');
      await client.connect();
      await client.query('BEGIN');
      await client.query(migration);
      await client.query('COMMIT');

      const snapshot = async () => ({
        cards: await rows('SELECT question, position, user_id, sync_version FROM flashcards WHERE deck_id = $1 ORDER BY position', [deck.id]),
        decks: await rows('SELECT name, sync_version FROM flashcard_decks ORDER BY sync_version'),
        quizzes: await rows('SELECT title, user_id, sync_version FROM quizzes ORDER BY user_id, sync_version'),
        counters: await rows('SELECT user_id, seq FROM sync_counters ORDER BY user_id'),
      });
      const first = await snapshot();
      // Cards are ordered by when they were made (q4 is the oldest), and belong to the deck's owner.
      expect(first.cards.map((card) => [card.question, card.position])).toEqual([['q4', 1], ['q3', 2], ['q2', 3], ['q1', 4], ['q0', 5]]);
      expect(first.cards.every((card) => card.user_id === one.id)).toBe(true);
      // One sequence per user: deck and quiz first, then the cards; the counter ends on the last number.
      const versions = [...first.decks, ...first.quizzes.filter((quiz) => quiz.user_id === one.id), ...first.cards]
        .map((row) => Number(row.sync_version)).sort((x, y) => x - y);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(Number(first.decks[0].sync_version)).toBe(1);
      expect(first.counters.map((row) => [row.user_id, Number(row.seq)]).sort()).toEqual([[one.id, 7], [two.id, 1]].sort());

      await client.query('BEGIN');
      await client.query(migration);
      await client.query('COMMIT');
      expect(await snapshot()).toEqual(first);

      // New writes continue each user's sequence.
      const [next] = await rows('UPDATE flashcards SET answer = $1 WHERE deck_id = $2 AND question = $3 RETURNING sync_version', ['b', deck.id, 'q0']);
      expect(Number(next.sync_version)).toBe(8);
    } finally {
      await client.end().catch(() => {});
      await legacy.drop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
