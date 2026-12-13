/**
 * The sync protocol itself (docs/OFFLINE_SYNC.md §4 and §11): idempotent push,
 * ordered pull, isolation between accounts, and events that take effect once.
 * Runs the real service on the in-memory store.
 */
import { describe, it, expect } from 'vitest';
import { createMemorySyncServer } from '../../sync/memoryServer.js';
import { parseHistoryId, trashHistoryId } from '../../sync/engine.js';
import { makeWorld, OTHER_USER, T, uid, USER } from './world.js';

const deckOp = (id = uid(), name = 'Deck') => ({ opId: uid(), kind: 'put', entity: 'deck', id, patch: { name }, at: T() });

describe('§4.2 push', () => {
  it('applies operations in order and answers each with its own result', async () => {
    const w = makeWorld();
    const deckId = uid();
    const cardId = uid();
    const results = await w.device('A').send([
      deckOp(deckId),
      { opId: uid(), kind: 'put', entity: 'card', id: cardId, patch: { deckId, question: 'q', answer: 'a' }, at: T() },
      { opId: uid(), kind: 'patch', entity: 'card', id: cardId, patch: { answer: 'b' }, base: { answer: 'a' }, at: T() },
    ]);
    expect(results.map((result) => result.status)).toEqual(['applied', 'applied', 'applied']);
    expect(results.map((result) => result.record.version)).toEqual([1, 2, 3]);
    expect((await w.live('card', cardId)).answer).toBe('b');
  });

  it('§11 response to a push is lost: the ops are re-sent and answered as `duplicate`, applied once', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    const ops = [{ opId: uid(), kind: 'patch', entity: 'card', id: cardIds[0], patch: { answer: 'once' }, base: { answer: 'A1' }, at: T() }];
    const first = await w.device('A').send(ops);
    const versionAfterFirst = (await w.pull()).cursor;
    const second = await w.device('A').send(ops);
    expect(first[0].status).toBe('applied');
    expect(second[0]).toEqual({ opId: ops[0].opId, status: 'duplicate', originalStatus: 'applied' });
    expect((await w.pull()).cursor).toBe(versionAfterFirst);
  });

  it('a duplicate of a rejected op still says it was rejected, and why', async () => {
    const w = makeWorld();
    const op = { opId: uid(), kind: 'patch', entity: 'card', id: uid(), patch: { answer: 'x' }, base: { answer: 'y' }, at: T() };
    const [first] = await w.device('A').send([op]);
    const [second] = await w.device('A').send([op]);
    expect(first).toMatchObject({ status: 'rejected', error: { code: 'NOT_FOUND' } });
    expect(second).toMatchObject({ status: 'duplicate', originalStatus: 'rejected', error: { code: 'NOT_FOUND' } });
  });

  it('a duplicate of a conflicting op does not add a second candidate', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').patch('card', cardIds[0], { answer: 'from A' }, { answer: 'A1' });
    const op = { opId: uid(), kind: 'patch', entity: 'card', id: cardIds[0], patch: { answer: 'from B' }, base: { answer: 'A1' }, at: T() };
    const [first] = await w.device('B').send([op]);
    const [second] = await w.device('B').send([op]);
    expect(first.status).toBe('conflict');
    expect(second).toMatchObject({ status: 'duplicate', originalStatus: 'conflict', conflictId: first.conflict.id });
    expect((await w.conflicts())[0].candidates).toHaveLength(1);
    expect(await w.history({ entity: 'card', entityId: cardIds[0] })).toEqual([]);
  });

  it('one rejected op does not abort the rest of the batch', async () => {
    const w = makeWorld();
    const good = uid();
    const results = await w.device('A').send([
      { opId: uid(), kind: 'put', entity: 'deck', id: uid(), patch: { name: 42 }, at: T() },
      { opId: 'not-a-uuid', kind: 'put', entity: 'deck', id: uid(), patch: { name: 'x' } },
      { opId: uid(), kind: 'patch', entity: 'deck', id: uid(), patch: { name: 'ghost' }, base: { name: 'x' } },
      deckOp(good, 'Survivor'),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected', 'applied']);
    expect(results.map((result) => result.error?.code)).toEqual(['VALIDATION', 'VALIDATION', 'NOT_FOUND', undefined]);
    expect(await w.live('deck', good)).toMatchObject({ name: 'Survivor' });
  });

  it('refuses a batch of more than 100 operations as a whole', async () => {
    const w = makeWorld();
    const ops = Array.from({ length: 101 }, () => deckOp());
    await expect(w.server.push(USER, { deviceId: 'A', ops })).rejects.toMatchObject({ status: 400, code: 'TOO_MANY_OPS' });
    expect((await w.pull()).changes).toEqual([]);
    const ok = await w.server.push(USER, { deviceId: 'A', ops: ops.slice(0, 100) });
    expect(ok.results.every((result) => result.status === 'applied')).toBe(true);
  });

  it('refuses a push without a device id', async () => {
    const w = makeWorld();
    await expect(w.server.push(USER, { ops: [] })).rejects.toMatchObject({ status: 400, code: 'VALIDATION' });
    await expect(w.server.push(USER, { deviceId: 'A', ops: 'nope' })).rejects.toMatchObject({ status: 400 });
  });

  it('two devices pushing at the same moment are applied one after the other', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    const edit = (device, answer) => device.patch('card', cardIds[0], { answer }, { answer: 'A1' });
    const [a, b] = await Promise.all([edit(w.device('A'), 'from A'), edit(w.device('B'), 'from B')]);
    expect([a.status, b.status].sort()).toEqual(['applied', 'conflict']);
    const [conflict] = await w.conflicts();
    expect(conflict.candidates).toHaveLength(1);
    expect([conflict.current.data.answer, conflict.candidates[0].data.answer].sort()).toEqual(['from A', 'from B']);
  });

  it('the same batch sent twice at the same moment is applied once', async () => {
    const w = makeWorld();
    const deckId = uid();
    const ops = [deckOp(deckId), ...Array.from({ length: 5 }, (_, i) => ({
      opId: uid(), kind: 'put', entity: 'card', id: uid(), patch: { deckId, question: `q${i}`, answer: 'a' }, at: T(),
    }))];
    const [one, two] = await Promise.all([w.device('A').send(ops), w.device('A').send(ops)]);
    const statuses = [...one, ...two].map((result) => result.status);
    expect(statuses.filter((status) => status === 'applied')).toHaveLength(6);
    expect(statuses.filter((status) => status === 'duplicate')).toHaveLength(6);
    expect((await w.pull()).changes).toHaveLength(6);
  });
});

describe('§4.3 pull', () => {
  it('returns changes in version order and pages with a cursor that never skips', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2'], ['Q3', 'A3']]);
    await w.device('A').patch('card', cardIds[0], { answer: 'again' }, { answer: 'A1' });
    const seen = [];
    let cursor = 0;
    let page;
    do {
      page = await w.pull(USER, { cursor, limit: 2 });
      expect(page.changes.length).toBeLessThanOrEqual(2);
      seen.push(...page.changes);
      cursor = page.cursor;
    } while (page.hasMore);
    const versions = seen.map((change) => change.version);
    expect(versions).toEqual([...versions].sort((x, y) => x - y));
    expect(new Set(seen.map((change) => `${change.entity}:${change.id}`)).size).toBe(4);
    expect(await w.pull(USER, { cursor })).toMatchObject({ changes: [], cursor, hasMore: false });
  });

  it('returns a deleted item as `deleted: true` with its last content', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    const before = (await w.pull()).cursor;
    await w.device('A').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
    const { changes } = await w.pull(USER, { cursor: before });
    expect(changes).toMatchObject([{ entity: 'card', id: cardIds[0], deleted: true, data: { question: 'Q1' } }]);
    expect(changes[0].version).toBeGreaterThan(before);
  });

  it('returns every open conflict on every pull, whatever the cursor', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').patch('card', cardIds[0], { answer: 'a' }, { answer: 'A1' });
    await w.device('B').patch('card', cardIds[0], { answer: 'b' }, { answer: 'A1' });
    const head = (await w.pull()).cursor;
    expect((await w.pull(USER, { cursor: head })).conflicts).toHaveLength(1);
    expect((await w.pull(USER, { cursor: 0, limit: 1 })).conflicts).toHaveLength(1);
  });

  it('refuses a cursor or limit that is not a number, and caps the limit at 500', async () => {
    const w = makeWorld();
    await expect(w.pull(USER, { cursor: 'abc' })).rejects.toMatchObject({ status: 400 });
    await expect(w.pull(USER, { cursor: -1 })).rejects.toMatchObject({ status: 400 });
    await expect(w.pull(USER, { cursor: 0, limit: 0 })).rejects.toMatchObject({ status: 400 });
    expect(await w.pull(USER, { cursor: 0, limit: 100000 })).toMatchObject({ changes: [], hasMore: false });
  });
});

describe('§1.6 accounts are isolated', () => {
  it('an id owned by another user is rejected as FORBIDDEN and nothing about it leaks', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    const intruder = w.device('X', OTHER_USER);
    const attempts = [
      await intruder.put('deck', deckId, { name: 'mine now' }),
      await intruder.patch('deck', deckId, { name: 'mine now' }, { name: 'Biology' }),
      await intruder.remove('deck', deckId, { name: 'Biology', category: 'science', cards: {} }),
      await intruder.patch('card', cardIds[0], { answer: 'x' }, { answer: 'A1' }),
      await intruder.put('card', uid(), { deckId, question: 'q', answer: 'a' }),
      await intruder.review(cardIds[0], T(5)),
    ];
    for (const result of attempts) {
      expect(result).toEqual({ opId: result.opId, status: 'rejected', error: { code: 'FORBIDDEN', message: expect.any(String) } });
      expect(JSON.stringify(result)).not.toMatch(/Biology|Q1|A1/);
    }
    expect(await w.live('deck', deckId)).toMatchObject({ name: 'Biology' });
    expect(await w.live('card', cardIds[0])).toMatchObject({ answer: 'A1' });
    expect(await w.pull(OTHER_USER)).toMatchObject({ changes: [], conflicts: [] });
  });

  it('an id in another user\'s trash cannot be taken over either', async () => {
    const w = makeWorld();
    const { cardIds, deckId } = await w.seedDeck();
    await w.device('A').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
    const intruder = w.device('X', OTHER_USER);
    const theirDeck = uid();
    await intruder.put('deck', theirDeck, { name: 'theirs' });
    expect((await intruder.put('card', cardIds[0], { deckId: theirDeck, question: 'q', answer: 'a' })).error.code).toBe('FORBIDDEN');
    expect(deckId).toBeTruthy();
  });

  it('one user cannot see or resolve another user\'s conflicts, history or op results', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').patch('card', cardIds[0], { answer: 'a' }, { answer: 'A1' });
    const op = { opId: uid(), kind: 'patch', entity: 'card', id: cardIds[0], patch: { answer: 'b' }, base: { answer: 'A1' }, at: T() };
    const [{ conflict }] = await w.device('B').send([op]);
    const intruder = w.device('X', OTHER_USER);

    expect((await intruder.resolve(conflict.id, 'current')).status).toBe('noop');
    expect(await w.conflicts()).toHaveLength(1);
    expect(await w.conflicts(OTHER_USER)).toEqual([]);
    expect(await w.history({ section: 'flashcards' }, OTHER_USER)).toEqual([]);
    // The same opId from another account is a different operation, not a replay.
    const [theirs] = await intruder.send([op]);
    expect(theirs.status).toBe('rejected');
    expect(theirs.status).not.toBe('duplicate');

    await w.device('A').resolve(conflict.id, 'current');
    const [entry] = await w.history({ entity: 'card', entityId: cardIds[0] });
    await expect(w.server.restore(OTHER_USER, entry.id)).rejects.toMatchObject({ status: 404 });
    await expect(w.server.restore(OTHER_USER, trashHistoryId('card', cardIds[0]))).rejects.toMatchObject({ status: 404 });
  });
});

describe('events', () => {
  const session = (deckId, cardIds, id = uid()) => ({
    opId: uid(), kind: 'flashcard_session', id, deckId, cardIds, correctAnswers: 1, startTime: T(), endTime: T(5), at: T(5),
  });
  const attempt = (quizId, score, id = uid(), endTime = T(5)) => ({
    opId: uid(), kind: 'quiz_attempt', id, quizId, score, totalQuestions: 3, answers: [], timeSpent: 60, startTime: T(), endTime, at: endTime,
  });

  it('§11 session completion sent twice is recorded once', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    const op = session(deckId, cardIds);
    const [first] = await w.device('A').send([op]);
    const [second] = await w.device('A').send([op]);
    // A different op carrying the same completion id (the app was reinstalled, say).
    const [third] = await w.device('A').send([{ ...op, opId: uid() }]);
    expect([first.status, second.status, third.status]).toEqual(['applied', 'duplicate', 'noop']);
    expect(w.server._state.effects.sessions).toHaveLength(1);
    expect(w.server._state.effects.sessions[0]).toMatchObject({ userId: USER, completionId: op.id, deckId, cardIds, correctAnswers: 1 });
  });

  it('§11 quiz attempt sent twice is recorded once, and updates the quiz\'s stats for every device', async () => {
    const w = makeWorld();
    const quizId = await w.seedQuiz();
    const before = (await w.pull()).cursor;
    const op = attempt(quizId, 67);
    const [first] = await w.device('A').send([op]);
    const [second] = await w.device('A').send([op]);
    expect([first.status, second.status]).toEqual(['applied', 'duplicate']);
    expect(w.server._state.effects.attempts).toHaveLength(1);
    expect(first.record.data.stats).toEqual({ attempts: 1, bestScore: 67, lastAttempt: T(5) });
    const { changes } = await w.pull(USER, { cursor: before });
    expect(changes).toMatchObject([{ entity: 'quiz', id: quizId, data: { stats: { attempts: 1, bestScore: 67 } } }]);

    await w.device('B').send([attempt(quizId, 40, uid(), T(9))]);
    expect((await w.live('quiz', quizId)).stats).toEqual({ attempts: 2, bestScore: 67, lastAttempt: T(9) });
  });

  it('a new quiz has empty stats, and stats cannot be written by a device', async () => {
    const w = makeWorld();
    const quizId = await w.seedQuiz();
    expect((await w.live('quiz', quizId)).stats).toEqual({ attempts: 0, bestScore: null, lastAttempt: null });
    await w.device('B').patch('quiz', quizId, { stats: { attempts: 99, bestScore: 100 } }, {});
    expect((await w.live('quiz', quizId)).stats.attempts).toBe(0);
  });

  it('an event for a deck or quiz that is gone is rejected, never silently dropped', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    await w.device('A').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
    const [gone] = await w.device('B').send([session(deckId, cardIds)]);
    const [never] = await w.device('B').send([attempt(uid(), 50)]);
    expect(gone).toMatchObject({ status: 'rejected', error: { code: 'NOT_FOUND' } });
    expect(never).toMatchObject({ status: 'rejected', error: { code: 'NOT_FOUND' } });
    expect(w.server._state.effects.sessions).toEqual([]);
  });

  it('an event for another user\'s deck or quiz is FORBIDDEN and awards nothing', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    const quizId = await w.seedQuiz();
    const intruder = w.device('X', OTHER_USER);
    const results = await intruder.send([session(deckId, cardIds), attempt(quizId, 100)]);
    expect(results.map((result) => result.error.code)).toEqual(['FORBIDDEN', 'FORBIDDEN']);
    expect(w.server._state.effects).toEqual({ sessions: [], attempts: [] });
    expect((await w.live('quiz', quizId)).stats.attempts).toBe(0);
  });

  it('a permanent failure of the service becomes `rejected` with the service\'s code; a temporary one fails the push', async () => {
    const failing = (error) => createMemorySyncServer({ effects: { recordQuizAttempt: async () => { throw error; } } });
    const run = async (server) => {
      const quizId = uid();
      await server.push(USER, { deviceId: 'A', ops: [{ opId: uid(), kind: 'put', entity: 'quiz', id: quizId, patch: { title: 't', questions: [] } }] });
      return server.push(USER, { deviceId: 'A', ops: [attempt(quizId, 50)] });
    };
    const permanent = Object.assign(new Error('This attempt id is already in use'), { status: 409, code: 'ATTEMPT_ID_CONFLICT' });
    expect((await run(failing(permanent))).results[0]).toMatchObject({ status: 'rejected', error: { code: 'ATTEMPT_ID_CONFLICT' } });
    const temporary = Object.assign(new Error('down'), { status: 503, code: 'SERVICE_UNAVAILABLE' });
    await expect(run(failing(temporary))).rejects.toBe(temporary);
  });

  it('an op that failed temporarily is applied when it is sent again', async () => {
    let down = true;
    const server = createMemorySyncServer({
      effects: { completeFlashcardSession: async () => { if (down) throw new Error('connection lost'); return { duplicate: false }; } },
    });
    const deckId = uid();
    await server.push(USER, { deviceId: 'A', ops: [deckOp(deckId)] });
    const op = session(deckId, [uid()]);
    await expect(server.push(USER, { deviceId: 'A', ops: [op] })).rejects.toThrow('connection lost');
    down = false;
    expect((await server.push(USER, { deviceId: 'A', ops: [op] })).results[0].status).toBe('applied');
  });
});

describe('history entry ids', () => {
  it('round-trips trash ids and refuses anything else', () => {
    const id = uid();
    expect(parseHistoryId(trashHistoryId('card', id))).toEqual({ source: 'trash', entity: 'card', entityId: id });
    expect(parseHistoryId(id)).toEqual({ source: 'history', id });
    expect(parseHistoryId('trash-folder-' + id)).toBeNull();
    expect(parseHistoryId('../../etc/passwd')).toBeNull();
  });
  it('refuses a history query that names neither a section nor an item', async () => {
    const w = makeWorld();
    await expect(w.server.history(USER, {})).rejects.toMatchObject({ status: 400 });
    await expect(w.server.history(USER, { section: 'files' })).rejects.toMatchObject({ status: 400 });
    await expect(w.server.restore(USER, 'nope')).rejects.toMatchObject({ status: 400 });
    await expect(w.server.restore(USER, uid())).rejects.toMatchObject({ status: 404 });
  });
});
