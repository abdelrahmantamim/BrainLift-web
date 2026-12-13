import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createFakeSync, type FakeSync } from '@/components/flashcards/testing/fakeSync';
import {
  DeckEditorSession,
  acquireDeckEditorSession,
  applyPendingEdit,
  deckEditDraftKey,
  releaseDeckEditorSession,
  resetDeckEditorSessions,
  type DeckEditDraft,
  type EditorBackend,
} from '../DeckEditorSession';
import { committableState, diffEditorState, type EditorState } from '../deckEditorModel';

/**
 * Lets pending promise continuations (and whatever they start) run. The fake
 * backend never uses timers, so draining microtasks is enough — and keeps
 * the property tests fast.
 */
const settle = async (rounds = 40): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

/**
 * Holds backend calls until the test lets them through, in call order — the
 * "commits finish later than the clicks" half of every scenario below.
 */
function createGate() {
  let open = true;
  const waiting: Array<() => void> = [];
  let running = 0;
  let maxRunning = 0;
  return {
    hold: () => {
      open = false;
    },
    wrapMutation<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return async (...args: A) => {
        if (!open) await new Promise<void>((resolve) => waiting.push(resolve));
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        try {
          return await fn(...args);
        } finally {
          running -= 1;
        }
      };
    },
    /** Draft writes: the value is what was passed at call time, stored when released. */
    wrapDraftSet(set: EditorBackend['drafts']['set']): EditorBackend['drafts']['set'] {
      return async <T,>(key: string, value: T) => {
        const snapshot = structuredClone(value);
        if (!open) await new Promise<void>((resolve) => waiting.push(resolve));
        await set(key, snapshot);
      };
    },
    release: async (count: number) => {
      for (let i = 0; i < count && waiting.length > 0; i += 1) {
        waiting.shift()!();
        await settle();
      }
    },
    openAll: () => {
      open = true;
      while (waiting.length > 0) waiting.shift()!();
    },
    /** A crash: whatever is still held never happens. */
    drop: () => {
      waiting.length = 0;
    },
    waiting: () => waiting.length,
    maxConcurrentMutations: () => maxRunning,
  };
}

function gatedBackend(fake: FakeSync, gate: ReturnType<typeof createGate>): EditorBackend {
  const { api } = fake;
  return {
    decks: { get: api.decks.get, update: gate.wrapMutation(api.decks.update) },
    cards: {
      list: api.cards.list,
      create: gate.wrapMutation(api.cards.create),
      update: gate.wrapMutation(api.cards.update),
      remove: gate.wrapMutation(api.cards.remove),
      setOrder: gate.wrapMutation(api.cards.setOrder),
    },
    drafts: { get: api.drafts.get, set: gate.wrapDraftSet(api.drafts.set), remove: api.drafts.remove },
  };
}

const storeState = (fake: FakeSync, deckId: string): EditorState => {
  const deck = fake.deck(deckId)!;
  return {
    name: deck.name,
    category: deck.category,
    tags: deck.tags,
    cards: fake.cardsOf(deckId).map(({ id, question, answer }) => ({ id, question, answer })),
  };
};

const mutationCalls = (fake: FakeSync) =>
  fake.calls.filter((call) => /^(decks\.update|cards\.(create|update|remove|setOrder))$/.test(call.name));

function setup(options: { cards?: Array<{ id: string; question: string; answer: string; citation?: string }>; gated?: boolean } = {}) {
  const fake = createFakeSync();
  const deckId = fake.seedDeck({
    id: 'deck-1',
    name: 'Biology',
    category: 'science',
    tags: ['cells'],
    cards: options.cards ?? [
      { id: 'a', question: 'Qa', answer: 'Aa', citation: 'p. 1' },
      { id: 'b', question: 'Qb', answer: 'Ab' },
      { id: 'c', question: 'Qc', answer: 'Ac' },
    ],
  });
  const gate = createGate();
  const backend = gatedBackend(fake, gate);
  let nextId = 0;
  const open = () =>
    new DeckEditorSession(deckId, backend, {
      pauseMs: Number.POSITIVE_INFINITY,
      newId: () => `new-${(nextId += 1)}`,
      retryMs: 5,
    });
  return { fake, deckId, gate, backend, open };
}

const ids = (state: EditorState) => state.cards.map((card) => card.id);
const present = (session: DeckEditorSession) => session.getSnapshot().history.present;

afterEach(() => {
  resetDeckEditorSessions();
});

describe('DeckEditorSession — loading', () => {
  it('loads the saved deck in order and starts with no history', async () => {
    const { open } = setup();
    const session = open();
    expect(session.getSnapshot().status).toBe('loading');
    await session.load();
    const snapshot = session.getSnapshot();
    expect(snapshot.status).toBe('ready');
    expect(snapshot.history.past).toEqual([]);
    expect(snapshot.history.present).toEqual({
      name: 'Biology',
      category: 'science',
      tags: ['cells'],
      cards: [
        { id: 'a', question: 'Qa', answer: 'Aa' },
        { id: 'b', question: 'Qb', answer: 'Ab' },
        { id: 'c', question: 'Qc', answer: 'Ac' },
      ],
    });
    expect(snapshot.saving).toBe(false);
  });

  it('reports a deck that does not exist, and picks it up when it appears', async () => {
    const fake = createFakeSync();
    const session = new DeckEditorSession('later', gatedBackend(fake, createGate()));
    await session.load();
    expect(session.getSnapshot().status).toBe('missing');
    fake.seedDeck({ id: 'later', name: 'Arrived', cards: [] });
    session.notifyStoreChanged();
    await session.whenIdle();
    expect(session.getSnapshot().status).toBe('ready');
    expect(present(session).name).toBe('Arrived');
  });

  it('ignores every action until it is ready', async () => {
    const { open, fake } = setup();
    const session = open();
    session.shuffle();
    session.type({ kind: 'name' }, 'too early');
    expect(session.addCard()).toBeNull();
    await session.load();
    await session.whenIdle();
    expect(present(session).name).toBe('Biology');
    expect(mutationCalls(fake)).toEqual([]);
  });
});

describe('DeckEditorSession — editing and saving', () => {
  it('saves each kind of change with exactly one minimal sync call', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();

    session.setCategory('math');
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({ name: 'decks.update', args: [deckId, { category: 'math' }] });

    session.setTags(['cells', 'dna']);
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({ name: 'decks.update', args: [deckId, { tags: ['cells', 'dna'] }] });

    session.type({ kind: 'card', cardId: 'b', field: 'answer' }, 'New answer');
    session.flushPending();
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({ name: 'cards.update', args: ['b', { answer: 'New answer' }] });

    session.moveCard('c', -1);
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({ name: 'cards.setOrder', args: [deckId, ['a', 'c', 'b']] });

    session.removeCard('a');
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({ name: 'cards.remove', args: ['a'] });

    session.shuffle();
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)?.name).toBe('cards.setOrder');

    expect(mutationCalls(fake)).toHaveLength(6);
    expect(storeState(fake, deckId)).toEqual(present(session));
    expect(session.getSnapshot().saving).toBe(false);
  });

  it('typing is one undo step per burst, not one per keystroke', async () => {
    const { open, fake } = setup();
    const session = open();
    await session.load();
    const target = { kind: 'card', cardId: 'a', field: 'question' } as const;

    for (const text of ['W', 'Wh', 'Wha', 'What']) session.type(target, text);
    // Nothing is an undo step or a sync call yet, but the screen shows the text…
    expect(session.getSnapshot().history.past).toHaveLength(0);
    expect(session.getVisibleState().cards[0].question).toBe('What');
    expect(session.getSnapshot().saving).toBe(true);
    // …and the draft already has it.
    await session.whenIdle();
    expect((fake.drafts.get(deckEditDraftKey('deck-1')) as DeckEditDraft).pending).toEqual({ target, value: 'What' });
    expect(mutationCalls(fake)).toEqual([]);

    session.flushPending(); // blur, or the pause timer
    expect(session.getSnapshot().history.past).toHaveLength(1);
    await session.whenIdle();
    expect(mutationCalls(fake)).toEqual([{ name: 'cards.update', args: ['a', { question: 'What' }] }]);

    session.undo();
    expect(present(session).cards[0].question).toBe('Qa');
    session.redo();
    expect(present(session).cards[0].question).toBe('What');
  });

  it('typing in another field ends the previous burst', async () => {
    const { open } = setup();
    const session = open();
    await session.load();
    session.type({ kind: 'card', cardId: 'a', field: 'question' }, 'one');
    session.type({ kind: 'card', cardId: 'a', field: 'answer' }, 'two');
    session.type({ kind: 'name' }, 'three');
    expect(session.getSnapshot().history.past).toHaveLength(2);
    session.flushPending();
    expect(session.getSnapshot().history.past).toHaveLength(3);
    expect(present(session).cards[0]).toEqual({ id: 'a', question: 'one', answer: 'two' });
    expect(present(session).name).toBe('three');
  });

  it('the pause timer ends a burst on its own', async () => {
    const { fake, deckId, backend } = setup();
    const session = new DeckEditorSession(deckId, backend, { pauseMs: 15 });
    await session.load();
    session.type({ kind: 'name' }, 'Paused');
    expect(session.getSnapshot().history.past).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await session.whenIdle();
    expect(session.getSnapshot().history.past).toHaveLength(1);
    expect(fake.deck(deckId)!.name).toBe('Paused');
  });

  it('Undo flushes the unsaved keystrokes first, so it takes back exactly that text', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    session.moveCard('a', 1);
    session.type({ kind: 'card', cardId: 'b', field: 'question' }, 'typed');
    session.undo();
    // Only the typing is undone; the move stays.
    expect(ids(present(session))).toEqual(['b', 'a', 'c']);
    expect(present(session).cards[0].question).toBe('Qb');
    session.redo();
    expect(present(session).cards[0].question).toBe('typed');
    await session.whenIdle();
    expect(storeState(fake, deckId)).toEqual(present(session));
  });

  it('a change undone before it was saved costs no sync call at all', async () => {
    const { open, fake, gate } = setup();
    const session = open();
    await session.load();
    gate.hold();
    session.removeCard('b');
    session.undo();
    session.shuffle();
    session.undo();
    gate.openAll();
    await session.whenIdle();
    expect(mutationCalls(fake)).toEqual([]);
  });

  it('undo of a saved removal re-creates the card under its original id, place, citation and schedule', async () => {
    const { open, fake, deckId } = setup();
    fake.remote.updateCard('b', { nextDue: '2030-01-01T00:00:00.000Z', interval: 12, repetitions: 4, easeFactor: 2.1, citation: 'p. 7' });
    const session = open();
    await session.load();

    session.removeCard('b');
    await session.whenIdle();
    expect(fake.cardsOf(deckId).map((card) => card.id)).toEqual(['a', 'c']);

    session.undo();
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)).toEqual({
      name: 'cards.create',
      args: [deckId, { question: 'Qb', answer: 'Ab', citation: 'p. 7' }, { id: 'b', afterCardId: 'a' }],
    });
    const restored = fake.cardsOf(deckId);
    expect(restored.map((card) => card.id)).toEqual(['a', 'b', 'c']);
    expect(restored[1]).toMatchObject({ nextDue: '2030-01-01T00:00:00.000Z', interval: 12, repetitions: 4, easeFactor: 2.1 });

    // The first card comes back first.
    session.removeCard('a');
    await session.whenIdle();
    session.undo();
    await session.whenIdle();
    expect(mutationCalls(fake).at(-1)?.args[2]).toEqual({ id: 'a', afterCardId: null });
    expect(fake.cardsOf(deckId).map((card) => card.id)).toEqual(['a', 'b', 'c']);
  });

  it('a new row is saved once something is typed in it, under the id it was given', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    const id = session.addCard()!;
    await session.whenIdle();
    expect(mutationCalls(fake)).toEqual([]);
    expect(session.getSnapshot().saving).toBe(false);

    session.type({ kind: 'card', cardId: id, field: 'question' }, 'New question');
    session.flushPending();
    await session.whenIdle();
    expect(mutationCalls(fake)).toEqual([
      { name: 'cards.create', args: [deckId, { question: 'New question', answer: '', citation: null }, { id, afterCardId: 'c' }] },
    ]);
  });

  it('an empty deck name is shown but not saved', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    session.type({ kind: 'name' }, '');
    session.flushPending();
    await session.whenIdle();
    expect(present(session).name).toBe('');
    expect(fake.deck(deckId)!.name).toBe('Biology');
    session.type({ kind: 'name' }, 'Chemistry');
    session.flushPending();
    await session.whenIdle();
    expect(fake.deck(deckId)!.name).toBe('Chemistry');
  });

  it('never runs two mutations at once and never drops one, however fast Undo/Redo/Shuffle are pressed', async () => {
    const { open, fake, deckId, gate } = setup();
    const session = open();
    await session.load();
    gate.hold();

    session.shuffle();
    await gate.release(1); // the write-ahead draft
    session.removeCard('a');
    session.undo();
    session.undo();
    await gate.release(1);
    session.redo();
    session.redo();
    session.shuffle();
    session.type({ kind: 'card', cardId: 'c', field: 'answer' }, 'fast');
    session.undo();
    session.redo();
    await gate.release(2);
    session.undo();
    session.undo();
    session.undo();
    session.undo();
    session.redo();

    gate.openAll();
    await session.whenIdle();
    expect(gate.maxConcurrentMutations()).toBeLessThanOrEqual(1);
    expect(storeState(fake, deckId)).toEqual(present(session));
    expect(session.getSnapshot().saving).toBe(false);
  });

  it('retries after a failed save and reports the failure meanwhile', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    fake.failNextCall('cards.setOrder', new Error("Couldn't save — storage is full"));
    session.moveCard('a', 1);
    await session.whenIdle();
    expect(session.getSnapshot().error).toBe("Couldn't save — storage is full");
    expect(session.getSnapshot().saving).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await session.whenIdle();
    expect(session.getSnapshot().error).toBeNull();
    expect(storeState(fake, deckId)).toEqual(present(session));
  });
});

describe('DeckEditorSession — the draft', () => {
  it('a reload restores the editor, its undo history and the half-typed text', async () => {
    const { open, fake, deckId } = setup();
    const first = open();
    await first.load();
    first.moveCard('a', 1);
    first.removeCard('c');
    first.undo();
    first.type({ kind: 'card', cardId: 'b', field: 'question' }, 'half-typed');
    await first.whenIdle();
    const before = first.getSnapshot().history;
    first.dispose(); // the tab is gone

    const second = open();
    await second.load();
    await second.whenIdle();
    const after = second.getSnapshot().history;
    // The typed text became a step (and is saved); everything before it is intact.
    expect(after.past).toEqual([...before.past, before.present]);
    expect(after.present.cards.find((card) => card.id === 'b')!.question).toBe('half-typed');
    // The typing cleared the redo stack — exactly as it would have without the reload.
    expect(after.future).toEqual([]);
    expect(storeState(fake, deckId)).toEqual(after.present);

    while (second.getSnapshot().history.past.length > 0) second.undo();
    await second.whenIdle();
    expect(fake.cardsOf(deckId).map((card) => card.id)).toEqual(['a', 'b', 'c']);
    expect(fake.cardsOf(deckId).map((card) => card.question)).toEqual(['Qa', 'Qb', 'Qc']);
  });

  it('a crash in the middle of a save finishes the save after the reload, without mistaking it for a remote change', async () => {
    const { open, fake, deckId, gate } = setup();
    const first = open();
    await first.load();
    gate.hold();
    first.removeCard('a');
    first.type({ kind: 'name' }, 'Renamed');
    first.flushPending();
    // Let the drafts through (the write-ahead one among them) until the
    // first of the two mutations has landed — then the tab dies.
    while (mutationCalls(fake).length === 0 && gate.waiting() > 0) await gate.release(1);
    expect(mutationCalls(fake)).toHaveLength(1);
    const visible = first.getVisibleState();
    first.dispose();
    gate.drop();
    gate.openAll();

    const second = open();
    await second.load();
    await second.whenIdle();
    expect(present(second)).toEqual(visible);
    expect(storeState(fake, deckId)).toEqual(visible);
    // Undo still knows the card that was removed.
    second.undo();
    second.undo();
    await second.whenIdle();
    expect(fake.cardsOf(deckId).map((card) => card.id)).toEqual(['a', 'b', 'c']);
    expect(fake.deck(deckId)!.name).toBe('Biology');
  });

  it('finish() saves everything and removes the draft', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    session.type({ kind: 'name' }, 'Final');
    expect(await session.finish()).toBe(true);
    expect(fake.deck(deckId)!.name).toBe('Final');
    expect(fake.drafts.has(deckEditDraftKey(deckId))).toBe(false);
    expect(session.isClosed()).toBe(true);
  });

  it('ignores a draft that is not in the expected shape', async () => {
    const { open, fake, deckId } = setup();
    fake.drafts.set(deckEditDraftKey(deckId), { v: 0, nonsense: true });
    const session = open();
    await session.load();
    expect(session.getSnapshot().status).toBe('ready');
    expect(present(session).name).toBe('Biology');
  });
});

describe('DeckEditorSession — changes from another device', () => {
  it('merges them into the editor without touching the undo history', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    session.moveCard('a', 1); // b a c
    await session.whenIdle();

    fake.remote.updateCard('c', { answer: 'theirs' });
    fake.remote.addCard(deckId, { id: 'r', question: 'Qr', answer: 'Ar' });
    fake.remote.updateDeck(deckId, { name: 'Renamed elsewhere' });
    session.notifyStoreChanged();
    await session.whenIdle();

    expect(present(session).name).toBe('Renamed elsewhere');
    expect(ids(present(session))).toEqual(['b', 'a', 'c', 'r']);
    expect(present(session).cards[2].answer).toBe('theirs');
    expect(session.getSnapshot().history.past).toHaveLength(1);
    // Merging is not an edit: nothing is sent back.
    expect(mutationCalls(fake)).toHaveLength(1);

    // Undo takes back the move only; the other device's changes stay.
    session.undo();
    await session.whenIdle();
    expect(fake.cardsOf(deckId).map((card) => card.id)).toEqual(['a', 'b', 'c', 'r']);
    expect(fake.deck(deckId)!.name).toBe('Renamed elsewhere');
    expect(fake.cardsOf(deckId)[2].answer).toBe('theirs');
  });

  it('never overwrites what is being typed', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    const target = { kind: 'card', cardId: 'a', field: 'question' } as const;
    session.type(target, 'my words');

    fake.remote.updateCard('a', { question: 'their words', answer: 'their answer' });
    session.notifyStoreChanged();
    await session.whenIdle();

    expect(session.getSnapshot().pending).toEqual({ target, value: 'my words' });
    expect(session.getVisibleState().cards[0]).toEqual({ id: 'a', question: 'my words', answer: 'their answer' });

    session.flushPending();
    await session.whenIdle();
    expect(fake.cardsOf(deckId)[0]).toMatchObject({ question: 'my words', answer: 'their answer' });
  });

  it('keeps the card being typed in even if the other device deleted it', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    session.type({ kind: 'card', cardId: 'b', field: 'answer' }, 'still typing');
    fake.remote.removeCard('b');
    session.notifyStoreChanged();
    await session.whenIdle();
    expect(ids(session.getVisibleState())).toEqual(['a', 'b', 'c']);
    session.flushPending();
    await session.whenIdle();
    expect(fake.cardsOf(deckId).map((card) => [card.id, card.answer])).toEqual([
      ['a', 'Aa'],
      ['b', 'still typing'],
      ['c', 'Ac'],
    ]);
  });

  it('keeps a local change that is waiting to be saved and applies it on top', async () => {
    const { open, fake, deckId, gate } = setup();
    const session = open();
    await session.load();
    gate.hold();
    session.setCategory('math');
    fake.remote.updateDeck(deckId, { category: 'history', name: 'Theirs' });
    session.notifyStoreChanged();
    gate.openAll();
    await session.whenIdle();
    expect(present(session)).toMatchObject({ category: 'math', name: 'Theirs' });
    expect(fake.deck(deckId)).toMatchObject({ category: 'math', name: 'Theirs' });
  });

  it('shows the deck as gone when it is deleted elsewhere', async () => {
    const { open, fake, deckId } = setup();
    const session = open();
    await session.load();
    fake.remote.removeDeck(deckId);
    session.notifyStoreChanged();
    await session.whenIdle();
    expect(session.getSnapshot().status).toBe('missing');
  });
});

describe('one session per open deck', () => {
  it('survives mount → unmount → mount and finishes its saves after the page is left', async () => {
    const { fake, deckId, backend } = setup();
    const first = acquireDeckEditorSession(deckId, backend, { pauseMs: Number.POSITIVE_INFINITY });
    releaseDeckEditorSession(first);
    const again = acquireDeckEditorSession(deckId, backend);
    expect(again).toBe(first);
    await again.whenIdle();

    again.type({ kind: 'name' }, 'Typed, then left the page');
    releaseDeckEditorSession(again);
    await again.whenIdle();
    await settle();
    expect(fake.deck(deckId)!.name).toBe('Typed, then left the page');
    expect(again.isClosed()).toBe(true);
    expect(acquireDeckEditorSession(deckId, backend)).not.toBe(first);
  });
});

// ───────────────────────────── property tests ─────────────────────────────

type Command =
  | { type: 'add'; after: number }
  | { type: 'type'; at: number; field: 'question' | 'answer'; text: string }
  | { type: 'name'; text: string }
  | { type: 'blur' }
  | { type: 'category'; value: string | null }
  | { type: 'tags'; value: string[] }
  | { type: 'remove'; at: number }
  | { type: 'move'; at: number; delta: -1 | 1 }
  | { type: 'shuffle' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'commit'; count: number };

const textArb = fc.constantFrom('', 'x', 'y', 'some text');
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ type: fc.constant('add' as const), after: fc.nat(12) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('type' as const),
      at: fc.nat(12),
      field: fc.constantFrom('question' as const, 'answer' as const),
      text: textArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('name' as const), text: fc.constantFrom('', 'A', 'B') }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('blur' as const) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('category' as const), value: fc.constantFrom(null, 'math', 'science') }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('tags' as const), value: fc.subarray(['t1', 't2', 't3']) }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('remove' as const), at: fc.nat(12) }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('move' as const), at: fc.nat(12), delta: fc.constantFrom(-1 as const, 1 as const) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('shuffle' as const) }) },
  { weight: 5, arbitrary: fc.record({ type: fc.constant('undo' as const) }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('redo' as const) }) },
  { weight: 6, arbitrary: fc.record({ type: fc.constant('commit' as const), count: fc.integer({ min: 1, max: 4 }) }) },
);

const startCardsArb = fc
  .integer({ min: 0, max: 5 })
  .map((count) => Array.from({ length: count }, (_, index) => ({ id: `s${index}`, question: `Q${index}`, answer: `A${index}` })));

async function perform(session: DeckEditorSession, gate: ReturnType<typeof createGate>, command: Command): Promise<void> {
  const cards = session.getVisibleState().cards;
  const target = cards.length > 0 && 'at' in command ? cards[command.at % cards.length] : undefined;
  switch (command.type) {
    case 'add':
      session.addCard(cards.length > 0 ? cards[command.after % (cards.length + 1)]?.id : undefined);
      return;
    case 'type':
      if (target) session.type({ kind: 'card', cardId: target.id, field: command.field }, command.text);
      return;
    case 'name':
      session.type({ kind: 'name' }, command.text);
      return;
    case 'blur':
      session.flushPending();
      return;
    case 'category':
      session.setCategory(command.value);
      return;
    case 'tags':
      session.setTags(command.value);
      return;
    case 'remove':
      if (target) session.removeCard(target.id);
      return;
    case 'move':
      if (target) session.moveCard(target.id, command.delta);
      return;
    case 'shuffle':
      session.shuffle();
      return;
    case 'undo':
      session.undo();
      return;
    case 'redo':
      session.redo();
      return;
    case 'commit':
      await gate.release(command.count);
      return;
  }
}

/** What the store must hold once saving has caught up with the screen. */
const expectSaved = (fake: FakeSync, deckId: string, session: DeckEditorSession): void => {
  const saved = storeState(fake, deckId);
  const visible = session.getVisibleState();
  expect(diffEditorState(saved, committableState(visible, saved))).toEqual([]);
  // The only things on screen that may be missing from the store are rows
  // that are completely empty and an emptied name field.
  const savedIds = new Set(saved.cards.map((card) => card.id));
  for (const card of visible.cards) {
    if (card.question.trim() !== '' || card.answer.trim() !== '') expect(savedIds.has(card.id)).toBe(true);
  }
};

describe('DeckEditorSession — properties', () => {
  it('whatever is done, at whatever speed, the saved deck ends up equal to the editor; undoing everything gives back the starting deck exactly', async () => {
    await fc.assert(
      fc.asyncProperty(startCardsArb, fc.array(commandArb, { maxLength: 45 }), fc.infiniteStream(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true })), async (startCards, commands, randomness) => {
        const { fake, deckId, gate, backend } = setup({ cards: startCards });
        let counter = 0;
        const session = new DeckEditorSession(deckId, backend, {
          pauseMs: Number.POSITIVE_INFINITY,
          newId: () => `n${(counter += 1)}`,
          random: () => randomness.next().value as number,
        });
        await session.load();
        const start = storeState(fake, deckId);

        gate.hold();
        for (const command of commands) await perform(session, gate, command);
        gate.openAll();
        session.flushPending();
        await session.whenIdle();

        expect(gate.maxConcurrentMutations()).toBeLessThanOrEqual(1);
        expect(session.getSnapshot().saving).toBe(false);
        expect(session.getSnapshot().error).toBeNull();
        expectSaved(fake, deckId, session);
        expect(session.getCommitted()).toEqual(storeState(fake, deckId));

        // Redo everything, then undo everything: nothing was lost on the way…
        while (session.getSnapshot().history.future.length > 0) session.redo();
        await session.whenIdle();
        expectSaved(fake, deckId, session);
        while (session.getSnapshot().history.past.length > 0) session.undo();
        await session.whenIdle();
        // …and the deck is the starting deck again: same cards, same ids, same order, same text.
        expect(present(session)).toEqual(start);
        expect(storeState(fake, deckId)).toEqual(start);

        session.dispose();
      }),
      { numRuns: 150 },
    );
  }, 120_000);

  it('a crash at any point restores exactly what the draft held, and saving catches up', async () => {
    await fc.assert(
      fc.asyncProperty(
        startCardsArb,
        fc.array(commandArb, { minLength: 1, maxLength: 30 }),
        fc.nat(6),
        fc.array(commandArb, { maxLength: 12 }),
        async (startCards, beforeCrash, landed, afterCrash) => {
          const { fake, deckId, gate, backend } = setup({ cards: startCards });
          let counter = 0;
          const options = { pauseMs: Number.POSITIVE_INFINITY, newId: () => `n${(counter += 1)}` };
          const first = new DeckEditorSession(deckId, backend, options);
          await first.load();
          const start = storeState(fake, deckId);

          gate.hold();
          for (const command of beforeCrash) await perform(first, gate, command);
          // Some of what was in flight still reaches the disk, the rest never happens.
          await gate.release(landed);
          first.dispose();
          gate.drop();
          gate.openAll();

          const draft = fake.drafts.get(deckEditDraftKey(deckId)) as DeckEditDraft | undefined;
          const expected = draft
            ? draft.pending
              ? applyPendingEdit(draft.history.present, draft.pending)
              : draft.history.present
            : storeState(fake, deckId);

          const second = new DeckEditorSession(deckId, backend, options);
          await second.load();
          expect(second.getVisibleState()).toEqual(expected);
          await second.whenIdle();
          expectSaved(fake, deckId, second);

          gate.hold();
          for (const command of afterCrash) await perform(second, gate, command);
          gate.openAll();
          second.flushPending();
          await second.whenIdle();
          expectSaved(fake, deckId, second);

          if (draft) {
            while (second.getSnapshot().history.past.length > 0) second.undo();
            await second.whenIdle();
            expect(storeState(fake, deckId)).toEqual(start);
          }
          second.dispose();
        },
      ),
      { numRuns: 150 },
    );
  }, 120_000);

  it('changes from another device arriving at any moment are merged, and the editor still converges with the store', async () => {
    type Remote =
      | { type: 'r-add'; id: string }
      | { type: 'r-edit'; at: number; text: string }
      | { type: 'r-remove'; at: number }
      | { type: 'r-name'; text: string }
      | { type: 'r-reverse' };
    const remoteArb: fc.Arbitrary<Remote> = fc.oneof(
      fc.record({ type: fc.constant('r-add' as const), id: fc.constantFrom('r1', 'r2', 'r3') }),
      fc.record({ type: fc.constant('r-edit' as const), at: fc.nat(12), text: fc.constantFrom('remote-1', 'remote-2') }),
      fc.record({ type: fc.constant('r-remove' as const), at: fc.nat(12) }),
      fc.record({ type: fc.constant('r-name' as const), text: fc.constantFrom('Remote A', 'Remote B') }),
      fc.record({ type: fc.constant('r-reverse' as const) }),
    );
    const stepArb = fc.oneof({ weight: 4, arbitrary: commandArb }, { weight: 1, arbitrary: remoteArb });

    await fc.assert(
      fc.asyncProperty(startCardsArb, fc.array(stepArb, { maxLength: 40 }), async (startCards, steps) => {
        const { fake, deckId, gate, backend } = setup({ cards: startCards });
        let counter = 0;
        const session = new DeckEditorSession(deckId, backend, { pauseMs: Number.POSITIVE_INFINITY, newId: () => `n${(counter += 1)}` });
        await session.load();
        const remoteAdded = new Set<string>();

        gate.hold();
        for (const step of steps) {
          const stored = fake.cardsOf(deckId);
          switch (step.type) {
            case 'r-add':
              if (!stored.some((card) => card.id === step.id) && !remoteAdded.has(step.id)) {
                remoteAdded.add(step.id);
                fake.remote.addCard(deckId, { id: step.id, question: `remote ${step.id}`, answer: 'remote' });
                session.notifyStoreChanged();
              }
              break;
            case 'r-edit':
              if (stored.length > 0) {
                fake.remote.updateCard(stored[step.at % stored.length].id, { answer: step.text });
                session.notifyStoreChanged();
              }
              break;
            case 'r-remove':
              if (stored.length > 0) {
                fake.remote.removeCard(stored[step.at % stored.length].id);
                session.notifyStoreChanged();
              }
              break;
            case 'r-name':
              fake.remote.updateDeck(deckId, { name: step.text });
              session.notifyStoreChanged();
              break;
            case 'r-reverse':
              fake.remote.setOrder(deckId, stored.map((card) => card.id).reverse());
              session.notifyStoreChanged();
              break;
            default:
              await perform(session, gate, step);
          }
          await settle();
          // What is being typed is never replaced or removed by a merge.
          const pending = session.getSnapshot().pending;
          if (pending && pending.target.kind === 'card') {
            const { cardId, field } = pending.target;
            expect(session.getVisibleState().cards.find((card) => card.id === cardId)?.[field]).toBe(pending.value);
          }
        }
        gate.openAll();
        session.flushPending();
        session.notifyStoreChanged();
        await session.whenIdle();

        expect(session.getSnapshot().status).toBe('ready');
        expect(session.getSnapshot().saving).toBe(false);
        expectSaved(fake, deckId, session);
        const visibleIds = session.getVisibleState().cards.map((card) => card.id);
        expect(new Set(visibleIds).size).toBe(visibleIds.length);
        session.dispose();
      }),
      { numRuns: 150 },
    );
  }, 120_000);
});
