import { describe, expect, it } from 'vitest';
import { Engine } from '../engine';
import { openIdbStorage, userDatabaseName } from '../storage';
import {
  TransportError,
  type Change,
  type EntityOp,
  type EntityRecord,
  type OutboxEntry,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type Result,
  type SyncTransport,
  type WireConflict,
} from '../types';
import { FakeBrowser, USER_A, createMemorySyncServer, openDevice, settle, syncAll, type Device } from './harness';

/** A server that says exactly what the test tells it to. */
class ScriptedTransport implements SyncTransport {
  pushes: PushRequest[] = [];
  pulls: number[] = [];
  answer: (request: PushRequest) => Result[] = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'applied' }));
  pages: Array<PullResponse | Error> = [];

  async push(_owner: string, request: PushRequest): Promise<PushResponse> {
    this.pushes.push(request);
    return { results: this.answer(request) };
  }

  async pull(_owner: string, cursor: number): Promise<PullResponse> {
    this.pulls.push(cursor);
    const next = this.pages.shift();
    if (next instanceof Error) throw next;
    return next ?? { changes: [], conflicts: [], cursor, hasMore: false };
  }

  async history() {
    return { entries: [] };
  }

  async restore() {
    return { records: [] };
  }

  async uploadFile() {}
}

async function scripted(browser = new FakeBrowser()): Promise<{ engine: Engine; transport: ScriptedTransport; browser: FakeBrowser; read: <T>(store: 'outbox' | 'entities' | 'attention' | 'conflicts') => Promise<T[]> }> {
  const transport = new ScriptedTransport();
  const storage = await openIdbStorage(userDatabaseName(USER_A), browser.idb);
  const engine = await Engine.open({ userId: USER_A, storage, transport, platform: browser.tab(), deviceId: 'device-x', deviceLabel: 'Test device', autoSync: false });
  return { engine, transport, browser, read: (store) => storage.read([store], (tx) => tx.getAll(store)) };
}

const deckChange = (id: string, version: number, data: Record<string, unknown>, deleted = false): Change => ({
  entity: 'deck',
  id,
  version,
  deleted,
  data: { name: 'Deck', category: null, tags: [], language: null, fileId: null, fileName: null, createdAt: '2026-01-01T00:00:00.000Z', lastReviewed: null, ...data },
});

const conflictFor = (deckId: string, id = '99999999-9999-4999-8999-999999999999'): WireConflict => ({
  id,
  entity: 'deck',
  entityId: deckId,
  deckId: null,
  reason: 'edit_edit',
  fields: ['name'],
  createdAt: '2026-01-05T09:00:00.000Z',
  current: { deleted: false, data: { name: 'Theirs' }, at: '2026-01-05T08:00:00.000Z', deviceId: 'device-other', deviceLabel: 'Firefox on Mac' },
  candidates: [{ id: '88888888-8888-4888-8888-888888888888', deviceId: 'device-x', deviceLabel: 'Test device', at: '2026-01-05T09:00:00.000Z', deleted: false, data: { name: 'Mine' } }],
});

describe('push results (spec §4.2)', () => {
  it.each(['applied', 'merged', 'noop', 'duplicate'] as const)('%s: the op leaves the outbox and its effect stays on screen', async (status) => {
    const { engine, transport, read } = await scripted();
    const deck = await engine.decks.create({ name: 'Mine' });
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status }));
    // The pull that follows brings the server's copy of it.
    transport.pages = [{ changes: [deckChange(deck.id, 1, { name: 'Mine' })], conflicts: [], cursor: 1, hasMore: false }];

    expect(await engine.syncNow()).toBe('ok');
    expect(await read('outbox')).toEqual([]);
    expect(engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0, needsAttention: 0 });
    expect(await engine.decks.get(deck.id)).toMatchObject({ name: 'Mine', pending: false });
  });

  it('a confirmed op keeps showing its effect until the pull that contains it, and is not sent again', async () => {
    const { engine, transport, read } = await scripted();
    transport.pages = [{ changes: [deckChange('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, { name: 'Server name' })], conflicts: [], cursor: 1, hasMore: false }];
    await engine.syncNow();
    await engine.decks.update('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { name: 'My name' });

    // Confirmed, but the pull fails: the server copy we hold is still the old one.
    transport.pages = [new TransportError('network', 'down')];
    expect(await engine.syncNow()).toBe('offline');
    expect((await engine.decks.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))).toMatchObject({ name: 'My name', pending: false });
    expect(engine.status().pendingChanges).toBe(0);
    const [kept] = await read<OutboxEntry>('outbox');
    expect(kept.acked).toBe(true);

    transport.pages = [{ changes: [deckChange('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 2, { name: 'My name' })], conflicts: [], cursor: 2, hasMore: false }];
    expect(await engine.syncNow()).toBe('ok');
    expect(transport.pushes).toHaveLength(1);
    expect(await read('outbox')).toEqual([]);
    expect((await engine.decks.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))!.name).toBe('My name');
  });

  it('a result that carries the record updates the server copy at once', async () => {
    const { engine, transport, read } = await scripted();
    const deck = await engine.decks.create({ name: 'Mine', tags: ['a', 'a'] });
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'merged', record: deckChange(deck.id, 7, { name: 'Mine', tags: ['a', 'b'] }) }));
    transport.pages = [new TransportError('network', 'down')];
    await engine.syncNow();

    expect(await read('outbox')).toEqual([]);
    expect((await engine.decks.get(deck.id))!.tags).toEqual(['a', 'b']);
    const [record] = await read<EntityRecord>('entities');
    expect(record.server).toMatchObject({ version: 7, deleted: false });
  });

  it('conflict: the op is dropped, the conflict is cached, and the screen shows the server copy again', async () => {
    const { engine, transport, read } = await scripted();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    transport.pages = [{ changes: [deckChange(id, 1, { name: 'Theirs' })], conflicts: [], cursor: 1, hasMore: false }];
    await engine.syncNow();
    await engine.decks.update(id, { name: 'Mine' });
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'conflict', conflict: conflictFor(id) }));
    transport.pages = [{ changes: [], conflicts: [conflictFor(id)], cursor: 1, hasMore: false }];

    expect(await engine.syncNow()).toBe('ok');
    expect(await read('outbox')).toEqual([]);
    const deck = (await engine.decks.get(id))!;
    expect(deck).toMatchObject({ name: 'Theirs', pending: false, conflictCount: 1 });

    const [conflict] = engine.openConflicts('flashcards');
    expect(conflict).toMatchObject({ entity: 'deck', entityId: id, section: 'flashcards', reason: 'edit_edit', fields: ['name'], deckId: null });
    expect(conflict.copies.map((copy) => [copy.id, copy.label, copy.data.name])).toEqual([
      ['current', 'Current version', 'Theirs'],
      ['88888888-8888-4888-8888-888888888888', 'This device', 'Mine'],
    ]);
    expect(engine.openConflicts('quizzes')).toEqual([]);
    expect(engine.openConflicts({ deckId: id })).toHaveLength(1);
    expect(engine.status().needsAttention).toBe(0);
  });

  it('rejected: the op moves to the attention list and is never dropped', async () => {
    const { engine, transport, read, browser } = await scripted();
    const deck = await engine.decks.create({ name: 'Refused' });
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'rejected', error: { code: 'VALIDATION', message: 'name is not valid' } }));

    expect(await engine.syncNow()).toBe('ok');
    expect(await read('outbox')).toEqual([]);
    expect(engine.status()).toMatchObject({ needsAttention: 1, pendingChanges: 0, state: 'saved' });
    expect(engine.attentionItems()).toMatchObject([{ kind: 'put', entity: 'deck', entityId: deck.id, message: 'name is not valid' }]);
    // The server never took it, so it is not shown as if it existed.
    expect(await engine.decks.get(deck.id)).toBeNull();
    const [stored] = await read<{ op: EntityOp; error: { code: string } }>('attention');
    expect(stored.op.patch).toMatchObject({ name: 'Refused' });
    expect(stored.error.code).toBe('VALIDATION');

    // Still there after a restart, until the student dismisses it.
    const again = await scripted(browser);
    expect(again.engine.status().needsAttention).toBe(1);
    await again.engine.dismissAttention(stored.op.opId);
    expect(again.engine.status().needsAttention).toBe(0);
    expect(await again.read('attention')).toEqual([]);
  });

  it('a duplicate of an op that was rejected the first time still goes to the attention list', async () => {
    const { engine, transport, read } = await scripted();
    await engine.decks.create({ name: 'Refused before' });
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'duplicate', originalStatus: 'rejected', error: { code: 'VALIDATION', message: 'still no' } }));
    await engine.syncNow();
    expect(await read('outbox')).toEqual([]);
    expect(engine.attentionItems()).toMatchObject([{ message: 'still no' }]);
  });

  it('an op with no result, or with a status this build does not know, stays in the outbox', async () => {
    const { engine, transport, read } = await scripted();
    const one = await engine.decks.create({ name: 'One' });
    await engine.decks.create({ name: 'Two' });
    await engine.decks.create({ name: 'Three' });
    transport.answer = (request) => [
      { opId: request.ops[0].opId, status: 'applied' },
      { opId: request.ops[1].opId, status: 'quantum-entangled' },
      // nothing at all for the third
    ].slice(0, request.ops.length === 3 ? 3 : 0) as Result[];
    transport.pages = [{ changes: [deckChange(one.id, 1, { name: 'One' })], conflicts: [], cursor: 1, hasMore: false }];

    expect(await engine.syncNow()).toBe('ok');
    const left = (await read<OutboxEntry>('outbox')).filter((entry) => !entry.acked);
    expect(left.map((entry) => (entry.op as EntityOp).patch!.name)).toEqual(['Two', 'Three']);
    expect(engine.status()).toMatchObject({ pendingChanges: 2, state: 'saving' });
    expect(engine.liveDecks().data.map((deck) => deck.name).sort()).toEqual(['One', 'Three', 'Two']);

    // Sent again next time, in order.
    transport.answer = (request) => request.ops.map((op) => ({ opId: op.opId, status: 'applied' }));
    await engine.syncNow();
    expect(transport.pushes[transport.pushes.length - 1].ops.map((op) => (op as EntityOp).patch!.name)).toEqual(['Two', 'Three']);
    expect(engine.status().pendingChanges).toBe(0);
  });

  it('sends the outbox in order, at most 100 ops per request', async () => {
    const { engine, transport } = await scripted();
    await engine.decks.create({ name: 'Big', cards: Array.from({ length: 230 }, (_, i) => ({ question: `Q${i}`, answer: 'a' })) });
    await engine.syncNow();

    expect(transport.pushes.map((push) => push.ops.length)).toEqual([100, 100, 31]);
    const sent = transport.pushes.flatMap((push) => push.ops as EntityOp[]);
    expect(sent[0]).toMatchObject({ entity: 'deck' });
    expect(sent.slice(1).map((op) => op.patch!.position)).toEqual(Array.from({ length: 230 }, (_, i) => i + 1));
    expect(transport.pushes[0]).toMatchObject({ deviceId: 'device-x', deviceLabel: 'Test device' });
  });
});

describe('pull and rebase (spec §4.3)', () => {
  it('rebuilds the local view from the new server copy plus what is still queued', async () => {
    const server = createMemorySyncServer();
    const one = await openDevice({ server });
    const two = await openDevice({ server });
    const deck = await one.engine.decks.create({ name: 'Shared', cards: [{ question: 'Q', answer: 'A' }] });
    await syncAll([one, two], 1);
    const [card] = await two.engine.cards.list(deck.id);

    // Two changes the question while cut off; one changes the answer and syncs.
    two.link.mode = 'down';
    await two.engine.cards.update(card.id, { question: 'Q from two' });
    await two.engine.syncNow();
    await one.engine.cards.update(card.id, { answer: 'A from one' });
    await one.engine.syncNow();

    two.link.mode = 'up';
    await two.engine.syncNow();
    await one.engine.syncNow();

    for (const device of [one, two]) {
      expect((await device.engine.cards.list(deck.id))[0]).toMatchObject({ question: 'Q from two', answer: 'A from one', pending: false });
    }
  });

  it('keeps a queued edit visible on top of a pulled change to another field', async () => {
    const { engine, transport } = await scripted();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    transport.pages = [{ changes: [deckChange(id, 1, { name: 'Name', category: 'Old' })], conflicts: [], cursor: 1, hasMore: false }];
    await engine.syncNow();
    await engine.decks.update(id, { name: 'My name' });

    // The push gets no answer for the op; the pull brings someone else's category change.
    transport.answer = () => [];
    transport.pages = [{ changes: [deckChange(id, 2, { name: 'Name', category: 'New' })], conflicts: [], cursor: 2, hasMore: false }];
    await engine.syncNow();
    expect(await engine.decks.get(id)).toMatchObject({ name: 'My name', category: 'New', pending: true });
  });

  it('pulls until hasMore is false and stores the cursor with each page', async () => {
    const { engine, transport, read } = await scripted();
    const ids = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'];
    transport.pages = [
      { changes: [deckChange(ids[0], 1, { name: 'One' })], conflicts: [], cursor: 1, hasMore: true },
      { changes: [deckChange(ids[1], 2, { name: 'Two' })], conflicts: [], cursor: 2, hasMore: true },
      new TransportError('network', 'connection dropped'),
    ];
    expect(await engine.syncNow()).toBe('offline');
    // The two pages that arrived are kept and will not be fetched again.
    expect(engine.liveDecks().data.map((deck) => deck.name).sort()).toEqual(['One', 'Two']);
    expect(engine.status().lastSyncedAt).toBeNull();

    transport.pages = [{ changes: [deckChange(ids[2], 3, { name: 'Three' })], conflicts: [], cursor: 3, hasMore: false }];
    expect(await engine.syncNow()).toBe('ok');
    expect(transport.pulls).toEqual([0, 1, 2, 2]);
    expect(await read('entities')).toHaveLength(3);
    expect(engine.status().lastSyncedAt).not.toBeNull();
  });

  it('a deletion from the server removes the item; an older copy never overwrites a newer one', async () => {
    const { engine, transport } = await scripted();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    transport.pages = [{ changes: [deckChange(id, 5, { name: 'Five' })], conflicts: [], cursor: 5, hasMore: false }];
    await engine.syncNow();
    transport.pages = [{ changes: [deckChange(id, 3, { name: 'Three' })], conflicts: [], cursor: 5, hasMore: false }];
    await engine.syncNow();
    expect((await engine.decks.get(id))!.name).toBe('Five');

    transport.pages = [{ changes: [deckChange(id, 6, {}, true)], conflicts: [], cursor: 6, hasMore: false }];
    await engine.syncNow();
    expect(await engine.decks.get(id)).toBeNull();
    expect(engine.liveDecks().data).toEqual([]);
  });

  it("replaces the conflict cache with the server's list on every pull", async () => {
    const { engine, transport } = await scripted();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    transport.pages = [{ changes: [deckChange(id, 1, { name: 'Theirs' })], conflicts: [conflictFor(id)], cursor: 1, hasMore: false }];
    await engine.syncNow();
    expect(engine.openConflicts('flashcards')).toHaveLength(1);
    expect((await engine.decks.get(id))!.conflictCount).toBe(1);

    // Resolved on another device: the next pull no longer lists it.
    transport.pages = [{ changes: [], conflicts: [], cursor: 1, hasMore: false }];
    await engine.syncNow();
    expect(engine.openConflicts('flashcards')).toEqual([]);
    expect((await engine.decks.get(id))!.conflictCount).toBe(0);
  });
});

describe('conflicts', () => {
  async function conflicted(): Promise<{ one: Device; two: Device; deckId: string; cardId: string }> {
    const server = createMemorySyncServer();
    const one = await openDevice({ server, label: 'Chrome on Windows' });
    const two = await openDevice({ server, label: 'Safari on iPhone' });
    const deck = await one.engine.decks.create({ name: 'Deck', cards: [{ question: 'Q', answer: 'A' }] });
    await syncAll([one, two], 1);
    const [card] = await one.engine.cards.list(deck.id);
    await one.engine.cards.update(card.id, { answer: 'A from one' });
    await two.engine.cards.update(card.id, { answer: 'A from two' });
    await one.engine.syncNow();
    await two.engine.syncNow();
    await one.engine.syncNow();
    return { one, two, deckId: deck.id, cardId: card.id };
  }

  it('both devices see the same conflict, in the deck it belongs to, with every copy labelled', async () => {
    const { one, two, deckId, cardId } = await conflicted();
    for (const device of [one, two]) {
      const [conflict] = device.engine.openConflicts({ deckId });
      expect(conflict).toMatchObject({ entity: 'card', entityId: cardId, deckId, section: 'flashcards', reason: 'edit_edit', fields: ['answer'] });
      expect(conflict.copies.map((copy) => copy.data.answer)).toEqual(['A from one', 'A from two']);
      expect((await device.engine.decks.get(deckId))!.conflictCount).toBe(1);
      expect((await device.engine.cards.list(deckId))[0]).toMatchObject({ answer: 'A from one', conflictId: conflict.id });
    }
    expect(one.engine.openConflicts('flashcards')[0].copies[1].label).toBe('Safari on iPhone');
    expect(two.engine.openConflicts('flashcards')[0].copies[1].label).toBe('This device');
    expect(one.engine.openConflicts('quizzes')).toEqual([]);
  });

  it('resolving works offline: the conflict disappears at once, the chosen copy shows, and one resolve op is queued', async () => {
    const { one, two, deckId } = await conflicted();
    const [conflict] = two.engine.openConflicts('flashcards');
    two.link.mode = 'down';
    await two.engine.conflicts.resolve(conflict.id, { keep: conflict.copies[1].id });
    await two.engine.conflicts.resolve(conflict.id, { keep: 'current' }); // a second click does nothing

    expect(two.engine.openConflicts('flashcards')).toEqual([]);
    expect((await two.engine.cards.list(deckId))[0]).toMatchObject({ answer: 'A from two', conflictId: null, pending: true });
    expect(two.engine.status().pendingChanges).toBe(1);

    two.link.mode = 'up';
    await syncAll([two, one], 2);
    for (const device of [one, two]) {
      expect(device.engine.openConflicts('flashcards')).toEqual([]);
      expect((await device.engine.cards.list(deckId))[0]).toMatchObject({ answer: 'A from two', pending: false });
    }
  });

  it('keep all turns every other copy into its own card', async () => {
    const { one, two, deckId } = await conflicted();
    const [conflict] = one.engine.openConflicts('flashcards');
    await one.engine.conflicts.resolve(conflict.id, { keep: 'all' });
    await syncAll([one, two], 2);
    for (const device of [one, two]) {
      expect((await device.engine.cards.list(deckId)).map((card) => card.answer)).toEqual(['A from one', 'A from two']);
      expect(device.engine.openConflicts('flashcards')).toEqual([]);
    }
  });

  it('refuses a choice that is not one of the copies', async () => {
    const { one } = await conflicted();
    const [conflict] = one.engine.openConflicts('flashcards');
    await expect(one.engine.conflicts.resolve(conflict.id, { keep: 'no-such-copy' })).rejects.toMatchObject({ code: 'not_found' });
    expect(one.engine.status().pendingChanges).toBe(0);
  });

  it('history and restore need a connection and bring a lost copy back as a new item', async () => {
    const { one, two, deckId } = await conflicted();
    const [conflict] = one.engine.openConflicts('flashcards');
    await one.engine.conflicts.resolve(conflict.id, { keep: 'current' });
    await syncAll([one, two], 2);

    one.link.mode = 'down';
    await expect(one.engine.conflicts.history({ section: 'flashcards' })).rejects.toMatchObject({ code: 'offline' });
    one.link.mode = 'up';

    const entries = await one.engine.conflicts.history({ section: 'flashcards' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ entity: 'card', reason: 'conflict_unchosen', label: 'Safari on iPhone' });
    expect(entries[0].data.answer).toBe('A from two');

    await one.engine.conflicts.restore(entries[0].id);
    expect((await one.engine.cards.list(deckId)).map((card) => card.answer)).toEqual(['A from one', 'A from two']);
    await two.engine.syncNow();
    expect((await two.engine.cards.list(deckId)).map((card) => card.answer)).toEqual(['A from one', 'A from two']);
  });
});

describe('a quiz edited on two devices (spec §5.1)', () => {
  it('a question the student did not touch is sent back as stored, so edits to different questions merge', async () => {
    const server = createMemorySyncServer();
    const quizId = '00000000-0000-4000-8000-0000000000a1';
    // As the mobile app or the REST endpoints may have stored it: an empty explanation, a field this app does not show.
    const stored = [
      { id: 'q1', question: 'Capital of Norway?', options: ['Oslo', 'Bergen'], correctAnswer: 0, explanation: '' },
      { id: 'q2', question: 'Capital of Peru?', options: ['Cusco', 'Lima'], correctAnswer: 1, explanation: '', hint: 'Not Cusco' },
    ];
    const seeded = await server.push(USER_A, {
      deviceId: 'seed',
      deviceLabel: 'Seed',
      ops: [
        {
          opId: '00000000-0000-4000-8000-0000000000b1',
          kind: 'put',
          entity: 'quiz',
          id: quizId,
          patch: { title: 'Capitals', description: null, questions: stored, tags: [], category: null, difficulty: null, sourceType: 'manual', createdAt: '2026-01-01T10:00:00.000Z' },
          at: '2026-01-01T10:00:00.000Z',
        },
      ],
    });
    expect(seeded.results[0].status).toBe('applied');

    const one = await openDevice({ server });
    const two = await openDevice({ server });
    await syncAll([one, two], 1);

    // Each editor saves the whole list, in the shape the app works with (no empty explanation, no `hint`).
    const shown = (await one.engine.quizzes.get(quizId))!.questions;
    expect(shown[1]).toEqual({ id: 'q2', question: 'Capital of Peru?', options: ['Cusco', 'Lima'], correctAnswer: 1, explanation: '' });
    const asEdited = shown.map(({ id, question, options, correctAnswer }) => ({ id, question, options, correctAnswer }));
    await one.engine.quizzes.update(quizId, { questions: [{ ...asEdited[0], question: 'What is the capital of Norway?' }, asEdited[1]] });
    await two.engine.quizzes.update(quizId, { questions: [asEdited[0], { ...asEdited[1], options: ['Cusco', 'Lima', 'Quito'] }] });
    // Saving without changing anything queues nothing at all.
    const queued = one.engine.status().pendingChanges;
    await one.engine.quizzes.update(quizId, { questions: [{ ...asEdited[0], question: 'What is the capital of Norway?' }, asEdited[1]] });
    expect(one.engine.status().pendingChanges).toBe(queued);

    await one.engine.syncNow();
    await two.engine.syncNow();
    await one.engine.syncNow();

    const sent = one.link.pushes.flatMap((push) => push.ops).find((op) => op.kind === 'patch') as EntityOp;
    expect((sent.patch?.questions as unknown[])[1]).toEqual(stored[1]);
    expect(two.link.answered.get(two.link.pushes[0].ops[0].opId)).toEqual(['merged']);

    for (const device of [one, two]) {
      expect(device.engine.openConflicts('quizzes')).toEqual([]);
      expect((await device.engine.quizzes.get(quizId))!.questions).toMatchObject([
        { id: 'q1', question: 'What is the capital of Norway?', options: ['Oslo', 'Bergen'] },
        { id: 'q2', question: 'Capital of Peru?', options: ['Cusco', 'Lima', 'Quito'] },
      ]);
    }
    const live = server._state.users.get(USER_A)!.entities.quiz.get(quizId)!.data.questions as Array<Record<string, unknown>>;
    expect(live.map((question) => [question.question, question.options])).toEqual([
      ['What is the capital of Norway?', ['Oslo', 'Bergen']],
      ['Capital of Peru?', ['Cusco', 'Lima', 'Quito']],
    ]);
    expect(server._state.users.get(USER_A)!.conflicts.size).toBe(0);
  });
});

describe('status', () => {
  it('goes saved → saving → saved around a successful sync', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    expect(device.engine.status()).toMatchObject({ state: 'saved', online: true, pendingChanges: 0, lastSyncedAt: null });
    await device.engine.decks.create({ name: 'D' });
    expect(device.engine.status()).toMatchObject({ state: 'saving', pendingChanges: 1 });
    await device.engine.syncNow();
    expect(device.engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0, lastSyncedAt: device.browser.clock.now });
  });

  it.each(['down', 'server-error'] as const)('a failed request (%s) means offline even though the browser says online', async (mode) => {
    const device = await openDevice({ server: createMemorySyncServer() });
    await device.engine.decks.create({ name: 'D' });
    device.link.mode = mode;
    expect(await device.engine.syncNow()).toBe('offline');
    expect(device.engine.status()).toMatchObject({ state: 'offline', online: false, pendingChanges: 1 });
    expect(device.engine.isOnline()).toBe(false);

    device.link.mode = 'up';
    expect(await device.engine.syncNow()).toBe('ok');
    expect(device.engine.status()).toMatchObject({ state: 'saved', online: true, pendingChanges: 0 });
  });

  it('does not even try while the browser reports no connection', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    await device.engine.decks.create({ name: 'D' });
    device.browser.online = false;
    expect(await device.engine.syncNow()).toBe('offline');
    expect(device.link.pushes).toEqual([]);
    expect(device.engine.status()).toMatchObject({ state: 'offline', online: false, pendingChanges: 1 });
  });

  it('401 pauses sync and keeps everything', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    const deck = await device.engine.decks.create({ name: 'Kept' });
    device.link.mode = 'unauthorized';
    expect(await device.engine.syncNow()).toBe('paused');
    expect(device.engine.status()).toMatchObject({ state: 'paused', pendingChanges: 1 });
    expect((await device.engine.decks.get(deck.id))!.name).toBe('Kept');

    // Signed in again: the same outbox goes out.
    device.link.mode = 'up';
    expect(await device.engine.syncNow()).toBe('ok');
    expect(device.engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0 });
  });

  it('429 is retried later without calling the device offline', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    await device.engine.decks.create({ name: 'D' });
    device.link.mode = 'busy';
    expect(await device.engine.syncNow()).toBe('error');
    expect(device.engine.status()).toMatchObject({ state: 'saving', online: true, pendingChanges: 1 });
  });

  it('a lost response is repaired by the retry: applied once, answered as a duplicate', async () => {
    const server = createMemorySyncServer();
    const device = await openDevice({ server });
    const deck = await device.engine.decks.create({ name: 'Once', cards: [{ question: 'q', answer: 'a' }] });
    device.link.dropNextPush = 'response';
    expect(await device.engine.syncNow()).toBe('offline');
    expect(device.engine.status().pendingChanges).toBe(2);

    expect(await device.engine.syncNow()).toBe('ok');
    expect(device.link.pushes).toHaveLength(2);
    expect(device.engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0 });
    const state = server._state.users.get(USER_A)!;
    expect(state.entities.deck.size).toBe(1);
    expect(state.entities.card.size).toBe(1);
    expect((await device.engine.decks.get(deck.id))!.cardCount).toBe(1);
  });
});

describe('triggers and backoff', () => {
  it('syncs ~300 ms after a mutation, once for a burst of them', async () => {
    const device = await openDevice({ server: createMemorySyncServer(), autoSync: true });
    device.browser.clock.advance(0);
    await settle();
    const before = device.link.pulls.length;
    await device.engine.decks.create({ name: 'One' });
    await device.engine.decks.create({ name: 'Two' });
    device.browser.clock.advance(250);
    await settle();
    expect(device.link.pushes).toHaveLength(0);
    device.browser.clock.advance(100);
    await settle();
    expect(device.link.pushes).toHaveLength(1);
    expect(device.link.pushes[0].ops).toHaveLength(2);
    expect(device.link.pulls.length).toBe(before + 1);
    await device.engine.stop({ flushTimeoutMs: 0 });
  });

  it('syncs on start, when the browser comes back online, when the tab becomes visible, and on a timer', async () => {
    const device = await openDevice({ server: createMemorySyncServer(), autoSync: true });
    device.browser.clock.advance(0);
    await settle();
    expect(device.link.pulls).toHaveLength(1);

    device.tab.fire('visible');
    device.browser.clock.advance(0);
    await settle();
    expect(device.link.pulls).toHaveLength(2);

    device.browser.setOnline(false);
    expect(device.engine.status()).toMatchObject({ state: 'offline', online: false });
    device.browser.setOnline(true);
    device.browser.clock.advance(0);
    await settle();
    expect(device.link.pulls).toHaveLength(3);
    expect(device.engine.status().online).toBe(true);

    device.browser.clock.advance(31_000);
    await settle();
    expect(device.link.pulls).toHaveLength(4);
    await device.engine.stop({ flushTimeoutMs: 0 });
  });

  it('backs off exponentially with jitter from 1 s to 60 s and resets on success', async () => {
    const device = await openDevice({ server: createMemorySyncServer(), autoSync: true });
    device.browser.clock.advance(0);
    await settle();
    device.link.mode = 'down';
    device.browser.randomValue = 1; // top of the jitter range
    await device.engine.decks.create({ name: 'D' });

    // Step the clock and note when each attempt is made.
    const attemptTimes: number[] = [];
    let seen = device.link.attempts;
    const started = device.browser.clock.now;
    while (device.browser.clock.now - started < 400_000) {
      // Jump straight to whichever timer is next (a retry, or the periodic tick).
      device.browser.clock.advance(Math.min(...device.browser.clock.pending()));
      await settle();
      if (device.link.attempts !== seen) {
        seen = device.link.attempts;
        attemptTimes.push(device.browser.clock.now - started);
      }
    }
    const gaps = attemptTimes.slice(1).map((time, index) => time - attemptTimes[index]);
    expect(attemptTimes[0]).toBe(300);
    expect(gaps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
    expect(gaps.slice(6).every((gap) => gap === 60_000)).toBe(true);
    expect(gaps.length).toBeGreaterThan(8);
    expect(device.engine.status().state).toBe('offline');

    // Jitter: the bottom of the range is half the ceiling.
    device.browser.randomValue = 0;
    device.link.mode = 'up';
    await device.engine.syncNow();
    expect(device.engine.status().state).toBe('saved');
    device.link.mode = 'down';
    await device.engine.decks.create({ name: 'E' });
    device.browser.clock.advance(300);
    await settle();
    expect(device.browser.clock.pending()).toContain(500);
    expect(device.browser.clock.pending()).not.toContain(1_000);
    await device.engine.stop({ flushTimeoutMs: 0 });
  });
});

describe('several tabs', () => {
  it('a change made in one tab shows up in the other, and either tab can send it', async () => {
    const server = createMemorySyncServer();
    const browser = new FakeBrowser();
    const first = await openDevice({ server, browser });
    const second = await openDevice({ server, browser });
    let notified = 0;
    second.engine.subscribe('data', () => {
      notified += 1;
    });

    const deck = await first.engine.decks.create({ name: 'From tab one' });
    await settle();
    expect(second.engine.liveDecks().data.map((d) => d.name)).toEqual(['From tab one']);
    expect(second.engine.status().pendingChanges).toBe(1);
    expect(notified).toBeGreaterThan(0);

    // The first tab is closed without ever syncing; the second delivers its work.
    await second.engine.syncNow();
    expect(second.link.pushes[0].ops).toHaveLength(1);
    await settle();
    expect(first.engine.status()).toMatchObject({ pendingChanges: 0, state: 'saved' });
    expect((await first.engine.decks.get(deck.id))!.pending).toBe(false);
    expect(server._state.users.get(USER_A)!.entities.deck.size).toBe(1);
  });

  it('two tabs changing the same item at the same moment both keep their change', async () => {
    const server = createMemorySyncServer();
    const browser = new FakeBrowser();
    const first = await openDevice({ server, browser });
    const deck = await first.engine.decks.create({ name: 'Deck', category: 'c' });
    const second = await openDevice({ server, browser });

    // Neither tab has heard of the other's write when it makes its own.
    await Promise.all([first.engine.decks.update(deck.id, { name: 'Renamed' }), second.engine.decks.update(deck.id, { category: 'changed' })]);
    await settle();
    for (const tab of [first, second]) {
      expect(await tab.engine.decks.get(deck.id)).toMatchObject({ name: 'Renamed', category: 'changed' });
      expect(tab.engine.status().pendingChanges).toBe(3);
    }
  });

  it.each([true, false])('only one tab syncs at a time (Web Locks: %s)', async (webLocks) => {
    const server = createMemorySyncServer();
    const browser = new FakeBrowser();
    browser.webLocks = webLocks;
    const first = await openDevice({ server, browser });
    const second = await openDevice({ server, browser });
    await first.engine.decks.create({ name: 'A', cards: [{ question: 'q', answer: 'a' }] });
    await settle();

    const outcomes = await Promise.all([first.engine.syncNow(), second.engine.syncNow()]);
    await settle();
    // Whoever went first sent both ops; nothing was sent twice.
    const sent = [...first.link.pushes, ...second.link.pushes].flatMap((push) => push.ops.map((op) => op.opId));
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
    expect(outcomes).toContain('ok');
    if (!webLocks) expect(outcomes).toContain('busy');

    await second.engine.syncNow();
    await first.engine.syncNow();
    await settle();
    for (const tab of [first, second]) {
      expect(tab.engine.status()).toMatchObject({ pendingChanges: 0, state: 'saved' });
      expect(tab.engine.liveDecks().data).toMatchObject([{ name: 'A', cardCount: 1, pending: false }]);
    }
  });

  it('a lease left behind by a dead tab expires', async () => {
    const server = createMemorySyncServer();
    const browser = new FakeBrowser();
    browser.webLocks = false;
    const dead = await openDevice({ server, browser });
    await dead.engine.decks.create({ name: 'Unsent' });
    dead.link.hangNextPush = 'request';
    void dead.engine.syncNow(); // never returns: the tab died holding the lease
    await settle();

    const alive = await openDevice({ server, browser });
    expect(await alive.engine.syncNow()).toBe('busy');
    browser.clock.advance(31_000);
    expect(await alive.engine.syncNow()).toBe('ok');
    expect(server._state.users.get(USER_A)!.entities.deck.size).toBe(1);
  });
});
