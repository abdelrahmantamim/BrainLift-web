import { describe, expect, it } from 'vitest';
import { calculateSpacedRepetition } from '@/utils/spacedRepetition';
import type { EntityOp, OutboxEntry, ReviewOp, StoreName, SyncStorage } from '../types';
import { SyncError } from '../types';
import { FakeBrowser, USER_A, createMemorySyncServer, openDevice, type Device } from './harness';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function outbox(device: Device): Promise<OutboxEntry[]> {
  const entries = await device.storage.read(['outbox'], (tx) => tx.getAll<OutboxEntry>('outbox'));
  return entries.sort((a, b) => a.seq - b.seq);
}

async function fresh(): Promise<Device> {
  return openDevice({ server: createMemorySyncServer() });
}

describe('decks', () => {
  it('creates a deck with its cards as ordered puts, durable before the call returns', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Biology', category: 'Science', tags: ['bio'], cards: [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2', citation: 'p. 3' }] });

    expect(deck).toMatchObject({ name: 'Biology', category: 'Science', tags: ['bio'], cardCount: 2, dueCount: 2, pending: true, conflictCount: 0, language: null, fileId: null, lastReviewed: null });
    expect(deck.id).toMatch(UUID);

    const ops = (await outbox(device)).map((entry) => entry.op as EntityOp);
    expect(ops.map((op) => [op.kind, op.entity])).toEqual([['put', 'deck'], ['put', 'card'], ['put', 'card']]);
    expect(new Set(ops.map((op) => op.opId)).size).toBe(3);
    ops.forEach((op) => expect(op.opId).toMatch(UUID));
    expect(ops[0].patch).toMatchObject({ name: 'Biology', category: 'Science', tags: ['bio'] });
    expect(ops[1].patch).toMatchObject({ deckId: deck.id, question: 'Q1', answer: 'A1', citation: null, position: 1, easeFactor: 2.5, repetitions: 0 });
    expect(ops[2].patch).toMatchObject({ question: 'Q2', citation: 'p. 3', position: 2 });

    // A second tab opening the same database sees everything without any network.
    const again = await openDevice({ server: createMemorySyncServer(), browser: device.browser });
    expect(again.engine.liveDecks().data.map((d) => d.name)).toEqual(['Biology']);
    expect((await again.engine.cards.list(deck.id)).map((card) => card.question)).toEqual(['Q1', 'Q2']);
  });

  it('rejects a deck without a name and writes nothing', async () => {
    const device = await fresh();
    await expect(device.engine.decks.create({ name: '   ' })).rejects.toMatchObject({ code: 'invalid' });
    expect(await outbox(device)).toEqual([]);
  });

  it('update sends only the fields that changed, with the values they replaced as base', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Old', category: 'A', tags: ['x'] });
    await device.engine.decks.update(deck.id, { name: 'New', category: 'A', tags: ['x', 'y'] });

    const op = (await outbox(device))[1].op as EntityOp;
    expect(op).toMatchObject({ kind: 'patch', entity: 'deck', id: deck.id, patch: { name: 'New', tags: ['x', 'y'] }, base: { name: 'Old', tags: ['x'] } });
    expect(Object.keys(op.patch!)).toEqual(['name', 'tags']);
    expect((await device.engine.decks.get(deck.id))?.name).toBe('New');
  });

  it('an update that changes nothing enqueues nothing', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Same' });
    await device.engine.decks.update(deck.id, { name: 'Same' });
    expect(await outbox(device)).toHaveLength(1);
  });

  it('updating something that does not exist is refused, not silently accepted', async () => {
    const device = await fresh();
    await expect(device.engine.decks.update('00000000-0000-4000-8000-00000000dead', { name: 'x' })).rejects.toBeInstanceOf(SyncError);
    await expect(device.engine.cards.update('00000000-0000-4000-8000-00000000dead', { question: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(device.engine.quizzes.update('00000000-0000-4000-8000-00000000dead', { title: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('remove carries every content field and every card the device saw, and hides the cards', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Doomed', category: 'C', tags: ['t'], cards: [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2' }] });
    const cards = await device.engine.cards.list(deck.id);
    await device.engine.decks.remove(deck.id);

    const entries = await outbox(device);
    const op = entries[entries.length - 1].op as EntityOp;
    expect(op.kind).toBe('delete');
    expect(op.base).toEqual({
      name: 'Doomed',
      category: 'C',
      tags: ['t'],
      cards: { [cards[0].id]: { question: 'Q1', answer: 'A1' }, [cards[1].id]: { question: 'Q2', answer: 'A2' } },
    });
    expect(await device.engine.decks.get(deck.id)).toBeNull();
    expect(await device.engine.cards.list(deck.id)).toEqual([]);
    expect(device.engine.liveDecks().data).toEqual([]);

    // Removing it again is nothing to do.
    await device.engine.decks.remove(deck.id);
    expect(await outbox(device)).toHaveLength(entries.length);
  });

  it('derives cardCount, dueCount and pending from the cards', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Counts', cards: [{ question: 'a', answer: 'a' }, { question: 'b', answer: 'b' }, { question: 'c', answer: 'c' }] });
    const [first, second] = await device.engine.cards.list(deck.id);
    await device.engine.cards.review(first.id, 5);
    await device.engine.cards.remove(second.id);

    const view = (await device.engine.decks.get(deck.id))!;
    expect(view.cardCount).toBe(2);
    // The reviewed card is scheduled for a later day; the untouched one is still due.
    expect(view.dueCount).toBe(1);
    expect(view.pending).toBe(true);

    await device.engine.syncNow();
    const synced = (await device.engine.decks.get(deck.id))!;
    expect(synced).toMatchObject({ cardCount: 2, dueCount: 1, pending: false });
    expect((await device.engine.cards.list(deck.id)).every((card) => !card.pending)).toBe(true);

    // A queued card change marks its deck as pending too.
    await device.engine.cards.update(first.id, { answer: 'changed' });
    expect((await device.engine.decks.get(deck.id))!.pending).toBe(true);
    expect((await device.engine.cards.list(deck.id)).map((card) => card.pending)).toEqual([true, false]);
  });
});

describe('cards', () => {
  async function deckWith(count: number): Promise<{ device: Device; deckId: string; ids: string[] }> {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Order', cards: Array.from({ length: count }, (_, i) => ({ question: `Q${i + 1}`, answer: `A${i + 1}` })) });
    return { device, deckId: deck.id, ids: (await device.engine.cards.list(deck.id)).map((card) => card.id) };
  }
  const questions = async (device: Device, deckId: string) => (await device.engine.cards.list(deckId)).map((card) => card.question);

  it('puts a new card last by default, first with afterCardId null, and between two cards with a midpoint', async () => {
    const { device, deckId, ids } = await deckWith(3);
    const last = await device.engine.cards.create(deckId, { question: 'last', answer: '' });
    expect(last.position).toBe(4);
    const first = await device.engine.cards.create(deckId, { question: 'first', answer: '' }, { afterCardId: null });
    expect(first.position).toBeLessThan(1);
    const middle = await device.engine.cards.create(deckId, { question: 'middle', answer: '' }, { afterCardId: ids[0] });
    expect(middle.position).toBe(1.5);
    expect(await questions(device, deckId)).toEqual(['first', 'Q1', 'middle', 'Q2', 'Q3', 'last']);

    // Only the new cards were written: nobody else's position changed.
    const kinds = (await outbox(device)).slice(4).map((entry) => entry.op.kind);
    expect(kinds).toEqual(['put', 'put', 'put']);
  });

  it('puts the first card of an empty deck at position 1', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'Empty' });
    expect((await device.engine.cards.create(deck.id, { question: 'only', answer: '' })).position).toBe(1);
  });

  it('renumbers the deck when two neighbours leave no room between them', async () => {
    const server = createMemorySyncServer();
    const one = await openDevice({ server });
    const two = await openDevice({ server });
    const deck = await one.engine.decks.create({ name: 'Shared', cards: [{ question: 'Q1', answer: '' }] });
    await one.engine.syncNow();
    await two.engine.syncNow();
    // Both devices append while apart: both new cards get position 2.
    await one.engine.cards.create(deck.id, { question: 'from one', answer: '' });
    const twin = await two.engine.cards.create(deck.id, { question: 'from two', answer: '' });
    await one.engine.syncNow();
    await two.engine.syncNow();
    const tied = await two.engine.cards.list(deck.id);
    expect(tied.map((card) => card.position)).toEqual([1, 2, 2]);

    const first = tied[1];
    const squeezed = await two.engine.cards.create(deck.id, { question: 'between', answer: '' }, { afterCardId: first.id });
    const cards = await two.engine.cards.list(deck.id);
    expect(cards.map((card) => card.id)).toEqual([tied[0].id, first.id, squeezed.id, tied[2].id]);
    expect(cards.map((card) => card.position)).toEqual([1, 2, 3, 4]);
    expect([first.id, tied[2].id]).toContain(twin.id);

    await two.engine.syncNow();
    await one.engine.syncNow();
    expect((await one.engine.cards.list(deck.id)).map((card) => card.id)).toEqual(cards.map((card) => card.id));
  });

  it('refuses a card for a deck that is gone, and a second card under a live id', async () => {
    const { device, deckId, ids } = await deckWith(1);
    await expect(device.engine.cards.create('00000000-0000-4000-8000-00000000dead', { question: 'q', answer: 'a' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(device.engine.cards.create(deckId, { question: 'q', answer: 'a' }, { id: ids[0] })).rejects.toMatchObject({ code: 'invalid' });
    await expect(device.engine.cards.create(deckId, { question: 'q', answer: 'a' }, { id: 'not-a-uuid' })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('update and remove capture the base the device saw', async () => {
    const { device, ids } = await deckWith(1);
    await device.engine.cards.update(ids[0], { question: 'Q1 edited', citation: 'ch. 2' });
    await device.engine.cards.remove(ids[0]);
    const ops = (await outbox(device)).slice(2).map((entry) => entry.op as EntityOp);
    expect(ops[0]).toMatchObject({ kind: 'patch', patch: { question: 'Q1 edited', citation: 'ch. 2' }, base: { question: 'Q1', citation: null } });
    expect(ops[1]).toMatchObject({ kind: 'delete', base: { question: 'Q1 edited', answer: 'A1', citation: 'ch. 2' } });
  });

  it('setOrder rewrites positions 1..n and patches only the cards that moved', async () => {
    const { device, deckId, ids } = await deckWith(4);
    const before = (await outbox(device)).length;
    await device.engine.cards.setOrder(deckId, [ids[0], ids[2], ids[1], ids[3], 'not-in-deck']);

    expect(await questions(device, deckId)).toEqual(['Q1', 'Q3', 'Q2', 'Q4']);
    const ops = (await outbox(device)).slice(before).map((entry) => entry.op as EntityOp);
    expect(ops.map((op) => [op.id, op.patch, op.base])).toEqual([
      [ids[2], { position: 2 }, { position: 3 }],
      [ids[1], { position: 3 }, { position: 2 }],
    ]);

    // The same order again changes nothing.
    await device.engine.cards.setOrder(deckId, [ids[0], ids[2], ids[1], ids[3]]);
    expect(await outbox(device)).toHaveLength(before + 2);
  });

  it('setOrder keeps cards it was not told about, after the ones it was', async () => {
    const { device, deckId, ids } = await deckWith(3);
    await device.engine.cards.setOrder(deckId, [ids[2], ids[0]]);
    expect(await questions(device, deckId)).toEqual(['Q3', 'Q1', 'Q2']);
    expect((await device.engine.cards.list(deckId)).map((card) => card.position)).toEqual([1, 2, 3]);
  });

  it('review computes the schedule with the shared SM-2 function and updates the card at once', async () => {
    const { device, deckId, ids } = await deckWith(1);
    const expected = calculateSpacedRepetition(2.5, 1, 0, 'good');
    const reviewed = await device.engine.cards.review(ids[0], 4);

    expect(reviewed).toMatchObject({ easeFactor: expected.easeFactor, interval: expected.interval, repetitions: expected.repetitions });
    expect(Date.parse(reviewed.lastReviewed!)).toBeGreaterThanOrEqual(device.browser.clock.now);
    expect(Math.abs(Date.parse(reviewed.nextDue!) - Date.parse(expected.nextDue))).toBeLessThan(5_000);

    const op = (await outbox(device)).pop()!.op as ReviewOp;
    expect(op).toMatchObject({ kind: 'review', id: ids[0], quality: 4, at: reviewed.lastReviewed });
    expect(op.schedule).toEqual({ easeFactor: reviewed.easeFactor, interval: reviewed.interval, repetitions: reviewed.repetitions, nextDue: reviewed.nextDue });
    expect((await device.engine.decks.get(deckId))!.lastReviewed).toBe(reviewed.lastReviewed);
  });

  it.each([
    [0, 'again'],
    [1, 'hard'],
    [2, 'hard'],
    [3, 'good'],
    [4, 'good'],
    [5, 'easy'],
  ] as const)('quality %i is the "%s" button', async (quality, rating) => {
    const { device, ids } = await deckWith(1);
    const expected = calculateSpacedRepetition(2.5, 1, 0, rating);
    const reviewed = await device.engine.cards.review(ids[0], quality);
    expect([reviewed.easeFactor, reviewed.interval, reviewed.repetitions]).toEqual([expected.easeFactor, expected.interval, expected.repetitions]);
  });

  it('a second review builds on the first, and is always later than it', async () => {
    const { device, ids } = await deckWith(1);
    const first = await device.engine.cards.review(ids[0], 4);
    const second = await device.engine.cards.review(ids[0], 4);
    expect(second.repetitions).toBe(first.repetitions + 1);
    expect(Date.parse(second.lastReviewed!)).toBeGreaterThan(Date.parse(first.lastReviewed!));
  });

  it('re-creating a card under an id this device deleted restores it, schedule included', async () => {
    const { device, deckId, ids } = await deckWith(2);
    const reviewed = await device.engine.cards.review(ids[0], 5);
    await device.engine.cards.remove(ids[0]);
    expect(await questions(device, deckId)).toEqual(['Q2']);

    const restored = await device.engine.cards.create(deckId, { question: 'Q1', answer: 'A1' }, { id: ids[0], afterCardId: null });
    expect(restored).toMatchObject({
      id: ids[0],
      question: 'Q1',
      easeFactor: reviewed.easeFactor,
      interval: reviewed.interval,
      repetitions: reviewed.repetitions,
      nextDue: reviewed.nextDue,
      lastReviewed: reviewed.lastReviewed,
      createdAt: reviewed.createdAt,
    });
    expect(await questions(device, deckId)).toEqual(['Q1', 'Q2']);
    const op = (await outbox(device)).pop()!.op as EntityOp;
    expect(op).toMatchObject({ kind: 'put', entity: 'card', id: ids[0] });

    // The same holds once the delete has reached the server: the put brings it back from the trash.
    await device.engine.syncNow();
    const afterSync = (await device.engine.cards.list(deckId)).find((card) => card.id === ids[0])!;
    expect(afterSync).toMatchObject({ repetitions: reviewed.repetitions, interval: reviewed.interval, pending: false });
  });

  it('restores a card whose delete was already synced', async () => {
    const { device, deckId, ids } = await deckWith(1);
    const reviewed = await device.engine.cards.review(ids[0], 5);
    await device.engine.cards.remove(ids[0]);
    await device.engine.syncNow();
    expect(await questions(device, deckId)).toEqual([]);

    await device.engine.cards.create(deckId, { question: 'Q1', answer: 'A1' }, { id: ids[0] });
    await device.engine.syncNow();
    const [card] = await device.engine.cards.list(deckId);
    expect(card).toMatchObject({ id: ids[0], repetitions: reviewed.repetitions, nextDue: reviewed.nextDue, pending: false });
  });

  // Undo/Redo in the deck editor: a card can come back with other text than it
  // had when it was deleted (the delete was the undo of "Add", the re-create
  // the redo of the typing; or two Undo presses saved as one step).
  for (const synced of [true, false]) {
    it(`re-creating a deleted card with different text keeps that text and raises no conflict (delete ${synced ? 'already synced' : 'not yet synced'})`, async () => {
      const server = createMemorySyncServer();
      const device = await openDevice({ server });
      const deckId = (await device.engine.decks.create({ name: 'Order', cards: [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2' }] })).id;
      const ids = (await device.engine.cards.list(deckId)).map((card) => card.id);
      await device.engine.syncNow();
      const reviewed = await device.engine.cards.review(ids[0], 5);
      await device.engine.cards.update(ids[0], { question: '', answer: '' });
      await device.engine.cards.remove(ids[0]);
      if (synced) await device.engine.syncNow();

      const restored = await device.engine.cards.create(deckId, { question: 'Rewritten', answer: '', citation: 'p. 9' }, { id: ids[0], afterCardId: null });
      expect(restored).toMatchObject({ id: ids[0], question: 'Rewritten', answer: '', citation: 'p. 9', repetitions: reviewed.repetitions, createdAt: reviewed.createdAt });

      // The put is the exact undo of the delete; the new text follows as an edit of it.
      const ops = (await outbox(device)).filter((entry) => !entry.acked).map((entry) => entry.op as EntityOp);
      expect(ops.slice(-2)).toMatchObject([
        { kind: 'put', entity: 'card', id: ids[0], patch: { question: '', answer: '', citation: null } },
        { kind: 'patch', entity: 'card', id: ids[0], patch: { question: 'Rewritten', citation: 'p. 9' }, base: { question: '', citation: null } },
      ]);

      await device.engine.syncNow();
      expect(device.engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0, needsAttention: 0 });
      expect((await device.engine.decks.get(deckId))!.conflictCount).toBe(0);
      const cards = await device.engine.cards.list(deckId);
      expect(cards.map((card) => [card.id, card.question, card.answer, card.citation, card.conflictId, card.pending])).toEqual([
        [ids[0], 'Rewritten', '', 'p. 9', null, false],
        [ids[1], 'Q2', 'A2', null, null, false],
      ]);
      expect(cards[0]).toMatchObject({ repetitions: reviewed.repetitions, nextDue: reviewed.nextDue });

      // A device that starts from the server gets the same card.
      const other = await openDevice({ server });
      await other.engine.syncNow();
      expect((await other.engine.cards.list(deckId)).map((card) => [card.id, card.question, card.citation])).toEqual([
        [ids[0], 'Rewritten', 'p. 9'],
        [ids[1], 'Q2', null],
      ]);
      expect((await other.engine.decks.get(deckId))!.conflictCount).toBe(0);
    });
  }
});

describe('quizzes and sessions', () => {
  const question = (text: string) => ({ question: text, options: ['a', 'b'], correctAnswer: 1 });

  it('creates a quiz and gives every question an id', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'Cells', questions: [question('one'), { ...question('two'), id: 'keep-me' }], difficulty: 'easy', tags: ['bio'] });
    expect(quiz).toMatchObject({ title: 'Cells', difficulty: 'easy', tags: ['bio'], description: null, pending: true, conflictId: null, stats: { attempts: 0, bestScore: null, lastAttempt: null } });
    expect(quiz.questions[0].id).toMatch(UUID);
    expect(quiz.questions[1].id).toBe('keep-me');
    const op = (await outbox(device))[0].op as EntityOp;
    expect(op).toMatchObject({ kind: 'put', entity: 'quiz', id: quiz.id });
    expect(op.patch).not.toHaveProperty('stats');
  });

  it('update sends the whole question list with the list it replaced as base', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'T', questions: [question('one')] });
    await device.engine.quizzes.update(quiz.id, { questions: [...quiz.questions, { id: '', ...question('two') }], title: 'T' });
    const op = (await outbox(device))[1].op as EntityOp;
    expect(Object.keys(op.patch!)).toEqual(['questions']);
    expect(op.base).toEqual({ questions: quiz.questions });
    const updated = (await device.engine.quizzes.get(quiz.id))!;
    expect(updated.questions.map((q) => q.question)).toEqual(['one', 'two']);
    expect(updated.questions[1].id).toMatch(UUID);
  });

  it('remove carries the content the device saw', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'T', description: 'd', questions: [question('one')], category: 'c' });
    await device.engine.quizzes.remove(quiz.id);
    const op = (await outbox(device))[1].op as EntityOp;
    expect(op.base).toEqual({ title: 'T', description: 'd', questions: quiz.questions, tags: [], category: 'c', difficulty: null });
    expect(await device.engine.quizzes.get(quiz.id)).toBeNull();
    expect(device.engine.liveQuizzes().data).toEqual([]);
  });

  it('recordAttempt enqueues one event with its own id and updates the stats at once', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'T', questions: [question('one')] });
    const attempt = { quizId: quiz.id, totalQuestions: 1, answers: [{ questionId: quiz.questions[0].id, selectedOption: 1, isCorrect: true }], timeSpent: 12, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:01:00.000Z' };
    await device.engine.quizzes.recordAttempt({ ...attempt, score: 60 });
    await device.engine.quizzes.recordAttempt({ ...attempt, score: 40, endTime: '2026-01-05T09:05:00.000Z' });

    expect((await device.engine.quizzes.get(quiz.id))!.stats).toEqual({ attempts: 2, bestScore: 60, lastAttempt: '2026-01-05T09:05:00.000Z' });
    const ops = (await outbox(device)).slice(1).map((entry) => entry.op);
    expect(ops.map((op) => op.kind)).toEqual(['quiz_attempt', 'quiz_attempt']);
    const ids = ops.map((op) => (op as { id: string }).id);
    expect(ids[0]).toMatch(UUID);
    expect(ids[0]).not.toBe(ids[1]);

    await device.engine.syncNow();
    expect((await device.engine.quizzes.get(quiz.id))!.stats).toEqual({ attempts: 2, bestScore: 60, lastAttempt: '2026-01-05T09:05:00.000Z' });
  });

  it('completeFlashcards enqueues one event and moves the deck\'s last-reviewed time', async () => {
    const device = await fresh();
    const deck = await device.engine.decks.create({ name: 'D', cards: [{ question: 'q', answer: 'a' }] });
    const [card] = await device.engine.cards.list(deck.id);
    await device.engine.sessions.completeFlashcards({ deckId: deck.id, cardIds: [card.id], correctAnswers: 1, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:10:00.000Z' });

    expect((await device.engine.decks.get(deck.id))!.lastReviewed).toBe('2026-01-05T09:10:00.000Z');
    const op = (await outbox(device)).pop()!.op;
    expect(op).toMatchObject({ kind: 'flashcard_session', deckId: deck.id, cardIds: [card.id], correctAnswers: 1 });
    expect((op as { id: string }).id).toMatch(UUID);
  });

  it('an attempt or session recorded twice under the same id counts once, before and after it was sent', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'T', questions: [question('one')] });
    const deck = await device.engine.decks.create({ name: 'D', cards: [{ question: 'q', answer: 'a' }] });
    const [card] = await device.engine.cards.list(deck.id);
    const attempt = { id: '11111111-1111-4111-8111-111111111111', quizId: quiz.id, score: 100, totalQuestions: 1, answers: [], timeSpent: 5, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:01:00.000Z' };
    const session = { id: '22222222-2222-4222-8222-222222222222', deckId: deck.id, cardIds: [card.id], correctAnswers: 1, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:10:00.000Z' };

    // Still waiting to be sent: the second call adds nothing.
    await device.engine.quizzes.recordAttempt(attempt);
    await device.engine.quizzes.recordAttempt(attempt);
    await device.engine.sessions.completeFlashcards(session);
    await device.engine.sessions.completeFlashcards(session);
    const kinds = (await outbox(device)).map((entry) => entry.op).filter((op) => op.kind === 'quiz_attempt' || op.kind === 'flashcard_session');
    expect(kinds.map((op) => [op.kind, (op as { id: string }).id])).toEqual([
      ['quiz_attempt', attempt.id],
      ['flashcard_session', session.id],
    ]);
    expect((await device.engine.quizzes.get(quiz.id))!.stats.attempts).toBe(1);

    // Already sent (a crash before the caller noted it): the server ignores the repeat.
    await device.engine.syncNow();
    await device.engine.quizzes.recordAttempt(attempt);
    await device.engine.sessions.completeFlashcards(session);
    await device.engine.syncNow();
    expect(await outbox(device)).toEqual([]);
    expect((await device.engine.quizzes.get(quiz.id))!.stats).toEqual({ attempts: 1, bestScore: 100, lastAttempt: '2026-01-05T09:01:00.000Z' });
  });

  it('an id that is not a UUID is replaced rather than sent', async () => {
    const device = await fresh();
    const quiz = await device.engine.quizzes.create({ title: 'T', questions: [question('one')] });
    await device.engine.quizzes.recordAttempt({ id: 'attempt-1', quizId: quiz.id, score: 100, totalQuestions: 1, answers: [], timeSpent: 5, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:01:00.000Z' });
    expect(((await outbox(device)).pop()!.op as { id: string }).id).toMatch(UUID);
  });

  it('a session without cards records nothing; an attempt without questions is refused', async () => {
    const device = await fresh();
    await device.engine.sessions.completeFlashcards({ deckId: '00000000-0000-4000-8000-000000000001', cardIds: [], correctAnswers: 0, startTime: 'x', endTime: 'y' });
    expect(await outbox(device)).toEqual([]);
    await expect(device.engine.quizzes.recordAttempt({ quizId: '00000000-0000-4000-8000-000000000001', score: 1, totalQuestions: 0, answers: [], timeSpent: 0, startTime: 'x', endTime: 'y' })).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('storage failures', () => {
  function failing(error: () => unknown, stores: StoreName[] = ['outbox']) {
    let armed = false;
    return {
      arm: () => {
        armed = true;
      },
      wrap: (inner: SyncStorage): SyncStorage => ({
        read: (names, fn) => inner.read(names, fn),
        write: (names, fn) => {
          if (armed && names.some((name) => stores.includes(name))) {
            // What IndexedDB does when the disk is full: the transaction aborts and nothing in it is kept.
            return inner.write(names, async (tx) => {
              await fn(tx);
              throw error();
            });
          }
          return inner.write(names, fn);
        },
        close: () => inner.close(),
      }),
    };
  }

  it('a full disk rejects the mutation with a clear message and changes nothing', async () => {
    const quota = failing(() => Object.assign(new Error('full'), { name: 'QuotaExceededError' }));
    const device = await openDevice({ server: createMemorySyncServer(), wrapStorage: quota.wrap });
    const deck = await device.engine.decks.create({ name: 'Kept' });
    quota.arm();

    await expect(device.engine.decks.update(deck.id, { name: 'Lost?' })).rejects.toMatchObject({ code: 'storage_full', message: "Couldn't save — storage is full" });
    await expect(device.engine.decks.create({ name: 'Never' })).rejects.toMatchObject({ code: 'storage_full' });

    // Neither the screen nor the disk pretends it was saved.
    expect(device.engine.liveDecks().data.map((d) => d.name)).toEqual(['Kept']);
    expect(await outbox(device)).toHaveLength(1);
    const reopened = await openDevice({ server: createMemorySyncServer(), browser: device.browser });
    expect(reopened.engine.liveDecks().data.map((d) => d.name)).toEqual(['Kept']);
  });

  it('any other failed transaction also rejects', async () => {
    const broken = failing(() => new Error('disk on fire'));
    const device = await openDevice({ server: createMemorySyncServer(), wrapStorage: broken.wrap });
    broken.arm();
    await expect(device.engine.decks.create({ name: 'x' })).rejects.toMatchObject({ code: 'storage_failed' });
    expect(device.engine.liveDecks().data).toEqual([]);
    expect(device.engine.status().pendingChanges).toBe(0);
  });

  it('refuses to open a database that belongs to another user', async () => {
    const browser = new FakeBrowser();
    const device = await openDevice({ server: createMemorySyncServer(), browser });
    await device.storage.write(['meta'], async (tx) => tx.put('meta', 'someone-else', 'owner'));
    await expect(openDevice({ server: createMemorySyncServer(), browser, userId: USER_A })).rejects.toMatchObject({ code: 'wrong_user' });
  });
});
