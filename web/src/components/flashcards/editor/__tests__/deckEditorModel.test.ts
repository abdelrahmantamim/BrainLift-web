import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { undoHistory, type UndoHistory } from '@/hooks/useUndoableState';
import {
  addCard,
  applyEditorOp,
  applyEditorOps,
  committableState,
  diffEditorState,
  editCard,
  editorStatesEqual,
  moveCard,
  moveCardTo,
  normalizeTags,
  opAppearsApplied,
  rebaseHistory,
  rebaseState,
  removeCard,
  setCategory,
  setName,
  setTags,
  shuffleCards,
  type EditorCard,
  type EditorOp,
  type EditorState,
} from '../deckEditorModel';

const card = (id: string, question = `q-${id}`, answer = `a-${id}`): EditorCard => ({ id, question, answer });

const deck = (overrides: Partial<EditorState> = {}): EditorState => ({
  name: 'Biology',
  category: 'science',
  tags: ['cells'],
  cards: [card('a'), card('b'), card('c')],
  ...overrides,
});

const ids = (state: EditorState): string[] => state.cards.map((entry) => entry.id);

// A small alphabet on purpose: collisions between "saved" and "on screen"
// (same id, same text, same tag) are where a diff or merge goes wrong.
const textArb = fc.constantFrom('', 'x', 'y', 'longer text', ' ');
const cardsArb = fc
  .uniqueArray(fc.constantFrom('c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'), { maxLength: 8 })
  .chain((cardIds) =>
    fc.tuple(...cardIds.map((id) => fc.record({ id: fc.constant(id), question: textArb, answer: textArb }))),
  );
const stateArb: fc.Arbitrary<EditorState> = fc.record({
  name: fc.constantFrom('Deck', 'Deck 2', 'Other'),
  category: fc.constantFrom(null, 'science', 'math'),
  tags: fc.uniqueArray(fc.constantFrom('t1', 't2', 't3', 't4'), { maxLength: 4 }),
  cards: cardsArb.map((cards) => [...cards]),
});

describe('operations', () => {
  it('return the same object when nothing changes', () => {
    const state = deck();
    expect(setName(state, 'Biology')).toBe(state);
    expect(setCategory(state, 'science')).toBe(state);
    expect(setTags(state, ['cells'])).toBe(state);
    expect(editCard(state, 'a', { question: 'q-a' })).toBe(state);
    expect(editCard(state, 'missing', { question: 'x' })).toBe(state);
    expect(removeCard(state, 'missing')).toBe(state);
    expect(moveCard(state, 'a', -1)).toBe(state);
    expect(moveCard(state, 'c', 1)).toBe(state);
    expect(addCard(state, card('a'))).toBe(state);
    const single = deck({ cards: [card('a')] });
    expect(shuffleCards(single)).toBe(single);
  });

  it('setCategory stores an empty selection as null', () => {
    expect(setCategory(deck(), '').category).toBeNull();
    expect(setCategory(deck(), 'math').category).toBe('math');
  });

  it('normalizes tags: trimmed, no empties, no case-insensitive repeats', () => {
    expect(normalizeTags([' a ', '', 'A', 'b', 'b ', '  '])).toEqual(['a', 'b']);
    expect(setTags(deck(), ['x', ' x', 'y']).tags).toEqual(['x', 'y']);
  });

  it('addCard appends, prepends or inserts after a card', () => {
    expect(ids(addCard(deck(), card('n')))).toEqual(['a', 'b', 'c', 'n']);
    expect(ids(addCard(deck(), card('n'), null))).toEqual(['n', 'a', 'b', 'c']);
    expect(ids(addCard(deck(), card('n'), 'a'))).toEqual(['a', 'n', 'b', 'c']);
    expect(ids(addCard(deck(), card('n'), 'gone'))).toEqual(['a', 'b', 'c', 'n']);
  });

  it('editCard changes only the given field', () => {
    const state = deck();
    const next = editCard(state, 'b', { answer: 'new' });
    expect(next.cards[1]).toEqual({ id: 'b', question: 'q-b', answer: 'new' });
    // untouched cards are shared, not copied (keeps the undo history small)
    expect(next.cards[0]).toBe(state.cards[0]);
    expect(next.cards[2]).toBe(state.cards[2]);
  });

  it('removeCard, moveCard and moveCardTo', () => {
    expect(ids(removeCard(deck(), 'b'))).toEqual(['a', 'c']);
    expect(ids(moveCard(deck(), 'b', -1))).toEqual(['b', 'a', 'c']);
    expect(ids(moveCard(deck(), 'b', 1))).toEqual(['a', 'c', 'b']);
    expect(ids(moveCardTo(deck(), 'a', 2))).toEqual(['b', 'c', 'a']);
    expect(ids(moveCardTo(deck(), 'c', -5))).toEqual(['c', 'a', 'b']);
  });

  it('shuffle keeps every card and always changes the order of two or more', () => {
    fc.assert(
      fc.property(stateArb, fc.infiniteStream(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true })), (state, stream) => {
        const shuffled = shuffleCards(state, () => stream.next().value as number);
        expect([...ids(shuffled)].sort()).toEqual([...ids(state)].sort());
        if (state.cards.length >= 2) expect(ids(shuffled)).not.toEqual(ids(state));
        else expect(shuffled).toBe(state);
      }),
    );
  });
});

describe('diffEditorState', () => {
  it('is empty for equal states', () => {
    expect(diffEditorState(deck(), deck())).toEqual([]);
  });

  it('issues one deck patch with only the changed fields', () => {
    expect(diffEditorState(deck(), deck({ name: 'Chemistry' }))).toEqual([
      { kind: 'deck.update', patch: { name: 'Chemistry' } },
    ]);
    expect(diffEditorState(deck(), deck({ category: null, tags: ['cells', 'dna'] }))).toEqual([
      { kind: 'deck.update', patch: { category: null, tags: ['cells', 'dna'] } },
    ]);
  });

  it('issues one update per edited card, with only the changed field', () => {
    const target = editCard(deck(), 'b', { answer: 'changed' });
    expect(diffEditorState(deck(), target)).toEqual([{ kind: 'card.update', id: 'b', patch: { answer: 'changed' } }]);
  });

  it('issues one remove per removed card and no reorder', () => {
    expect(diffEditorState(deck(), removeCard(deck(), 'b'))).toEqual([{ kind: 'card.remove', id: 'b' }]);
  });

  it('creates an appended card after the last card, without a reorder', () => {
    expect(diffEditorState(deck(), addCard(deck(), card('n', 'Q', 'A')))).toEqual([
      { kind: 'card.create', id: 'n', question: 'Q', answer: 'A', afterCardId: 'c' },
    ]);
  });

  it('re-creates a card under its original id at its original place', () => {
    const committed = removeCard(deck(), 'a');
    expect(diffEditorState(committed, deck())).toEqual([
      { kind: 'card.create', id: 'a', question: 'q-a', answer: 'a-a', afterCardId: null },
    ]);
    const withoutMiddle = removeCard(deck(), 'b');
    expect(diffEditorState(withoutMiddle, deck())).toEqual([
      { kind: 'card.create', id: 'b', question: 'q-b', answer: 'a-b', afterCardId: 'a' },
    ]);
  });

  it('issues a single setOrder for a move or a shuffle', () => {
    expect(diffEditorState(deck(), moveCard(deck(), 'c', -1))).toEqual([
      { kind: 'cards.setOrder', ids: ['a', 'c', 'b'] },
    ]);
    const shuffled = shuffleCards(deck(), () => 0.3);
    const ops = diffEditorState(deck(), shuffled);
    expect(ops).toEqual([{ kind: 'cards.setOrder', ids: ids(shuffled) }]);
  });

  it('combines everything into the minimal list', () => {
    let target = deck({ name: 'New' });
    target = removeCard(target, 'a');
    target = editCard(target, 'c', { question: 'edited' });
    target = addCard(target, card('n'), null);
    expect(diffEditorState(deck(), target)).toEqual([
      { kind: 'deck.update', patch: { name: 'New' } },
      { kind: 'card.remove', id: 'a' },
      { kind: 'card.create', id: 'n', question: 'q-n', answer: 'a-n', afterCardId: null },
      { kind: 'card.update', id: 'c', patch: { question: 'edited' } },
    ]);
  });

  it('property: applying the diff to the saved deck always gives the target', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (committed, target) => {
        const ops = diffEditorState(committed, target);
        const result = applyEditorOps(committed, ops);
        expect(result).toEqual(target);
        // and the diff of two equal decks is empty
        expect(diffEditorState(result, target)).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });

  it('property: the diff is minimal — no op can be left out, and each kind is used at most as often as needed', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (committed, target) => {
        const ops = diffEditorState(committed, target);
        expect(ops.filter((op) => op.kind === 'deck.update').length).toBeLessThanOrEqual(1);
        expect(ops.filter((op) => op.kind === 'cards.setOrder').length).toBeLessThanOrEqual(1);
        const committedIds = new Set(ids(committed));
        const targetIds = new Set(ids(target));
        expect(ops.filter((op) => op.kind === 'card.remove').map((op) => (op as { id: string }).id).sort()).toEqual(
          [...committedIds].filter((id) => !targetIds.has(id)).sort(),
        );
        expect(ops.filter((op) => op.kind === 'card.create').map((op) => (op as { id: string }).id).sort()).toEqual(
          [...targetIds].filter((id) => !committedIds.has(id)).sort(),
        );
        for (let skip = 0; skip < ops.length; skip += 1) {
          const without = ops.filter((_, index) => index !== skip);
          expect(editorStatesEqual(applyEditorOps(committed, without), target)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('property: every prefix of a diff is recognised as applied, and the rest as not yet needed', () => {
    fc.assert(
      fc.property(stateArb, stateArb, fc.nat(), (committed, target, cut) => {
        const ops = diffEditorState(committed, target);
        const done = ops.length === 0 ? 0 : cut % (ops.length + 1);
        const store = applyEditorOps(committed, ops.slice(0, done));
        // Folding in the ops that look applied reconstructs the store exactly:
        // this is how a crashed save is told apart from another device's change.
        const reconstructed = ops.reduce(
          (state: EditorState, op: EditorOp) => (opAppearsApplied(store, op) ? applyEditorOp(state, op) : state),
          committed,
        );
        expect(reconstructed).toEqual(store);
      }),
      { numRuns: 500 },
    );
  });
});

describe('committableState', () => {
  it('holds back rows that were never saved and are still empty', () => {
    const committed = deck();
    const target = addCard(addCard(deck(), card('n', '', '')), card('m', 'Q', ''));
    expect(ids(committableState(target, committed))).toEqual(['a', 'b', 'c', 'm']);
  });

  it('keeps a saved card that was emptied (it is updated, not deleted)', () => {
    const committed = deck();
    const target = editCard(deck(), 'b', { question: '', answer: '' });
    expect(committableState(target, committed)).toBe(target);
    expect(diffEditorState(committed, committableState(target, committed))).toEqual([
      { kind: 'card.update', id: 'b', patch: { question: '', answer: '' } },
    ]);
  });

  it('keeps the saved name while the name field is empty', () => {
    const committed = deck();
    expect(committableState(deck({ name: '   ' }), committed).name).toBe('Biology');
    expect(diffEditorState(committed, committableState(deck({ name: '' }), committed))).toEqual([]);
  });

  it('returns the same object when there is nothing to hold back', () => {
    const target = deck({ name: 'X' });
    expect(committableState(target, deck())).toBe(target);
  });
});

describe('rebaseState (merging another device\'s change)', () => {
  it('does nothing when the saved deck did not change', () => {
    const snapshot = deck({ name: 'mine' });
    expect(rebaseState(snapshot, deck(), deck())).toBe(snapshot);
  });

  it('takes a remote field change when there is no local difference', () => {
    const merged = rebaseState(deck(), deck(), deck({ name: 'Remote', category: 'math' }));
    expect(merged.name).toBe('Remote');
    expect(merged.category).toBe('math');
  });

  it('keeps the local value of a field the student changed', () => {
    const merged = rebaseState(deck({ name: 'Mine' }), deck(), deck({ name: 'Remote', category: 'math' }));
    expect(merged.name).toBe('Mine');
    expect(merged.category).toBe('math');
  });

  it('merges tags as sets when both sides changed them', () => {
    const merged = rebaseState(deck({ tags: ['cells', 'local'] }), deck(), deck({ tags: ['remote'] }));
    expect(merged.tags).toEqual(['local', 'remote']);
  });

  it('merges a remote edit of a card per field', () => {
    const base = deck();
    const local = editCard(base, 'a', { question: 'my question' });
    const remote = editCard(editCard(base, 'a', { question: 'their question', answer: 'their answer' }), 'b', {
      answer: 'B2',
    });
    const merged = rebaseState(local, base, remote);
    expect(merged.cards[0]).toEqual({ id: 'a', question: 'my question', answer: 'their answer' });
    expect(merged.cards[1]).toEqual({ id: 'b', question: 'q-b', answer: 'B2' });
  });

  it('inserts a remotely added card after the card it follows there, keeping local-only rows', () => {
    const base = deck();
    const local = addCard(base, card('mine'), 'a');
    const remote = addCard(base, card('theirs'), 'b');
    expect(ids(rebaseState(local, base, remote))).toEqual(['a', 'mine', 'b', 'theirs', 'c']);
    const first = addCard(base, card('theirs'), null);
    expect(ids(rebaseState(local, base, first))).toEqual(['theirs', 'a', 'mine', 'b', 'c']);
  });

  it('drops a remotely removed card, unless it has unsaved local text (state on screen only)', () => {
    const base = deck();
    const remote = removeCard(base, 'b');
    expect(ids(rebaseState(base, base, remote, { keepLocalEdits: true }))).toEqual(['a', 'c']);
    const edited = editCard(base, 'b', { answer: 'typing…' });
    expect(ids(rebaseState(edited, base, remote, { keepLocalEdits: true }))).toEqual(['a', 'b', 'c']);
    expect(ids(rebaseState(edited, base, remote))).toEqual(['a', 'c']);
    expect(ids(rebaseState(base, base, remote, { protectCardIds: new Set(['b']) }))).toEqual(['a', 'b', 'c']);
  });

  it('takes a remote reorder only when the local order is still the saved one', () => {
    const base = deck();
    const remote = moveCardTo(base, 'c', 0);
    expect(ids(rebaseState(base, base, remote))).toEqual(['c', 'a', 'b']);
    const reorderedHere = moveCardTo(base, 'a', 2);
    expect(ids(rebaseState(reorderedHere, base, remote))).toEqual(['b', 'c', 'a']);
    const withLocalRow = addCard(base, card('mine'), 'a');
    expect(ids(rebaseState(withLocalRow, base, remote))).toEqual(['c', 'mine', 'a', 'b']);
  });

  it('property: a snapshot without local changes becomes exactly the remote deck', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (base, remote) => {
        expect(rebaseState(base, base, remote, { keepLocalEdits: true })).toEqual(remote);
        expect(rebaseState(base, base, remote)).toEqual(remote);
      }),
      { numRuns: 500 },
    );
  });

  it('property: nothing changes when the remote deck equals the base', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (snapshot, base) => {
        expect(rebaseState(snapshot, base, base, { keepLocalEdits: true })).toBe(snapshot);
      }),
    );
  });

  it('property: local values always survive, remote additions always arrive, ids stay unique', () => {
    fc.assert(
      fc.property(stateArb, stateArb, stateArb, (snapshot, base, remote) => {
        const merged = rebaseState(snapshot, base, remote, { keepLocalEdits: true });
        const mergedIds = ids(merged);
        expect(new Set(mergedIds).size).toBe(mergedIds.length);
        if (snapshot.name !== base.name) expect(merged.name).toBe(snapshot.name);
        if (snapshot.category !== base.category) expect(merged.category).toBe(snapshot.category);
        const baseById = new Map(base.cards.map((entry) => [entry.id, entry]));
        for (const local of snapshot.cards) {
          const saved = baseById.get(local.id);
          const kept = merged.cards.find((entry) => entry.id === local.id);
          if (!saved) {
            // a row that exists only here is never dropped or altered
            expect(kept).toEqual(local);
          } else if (kept) {
            if (local.question !== saved.question) expect(kept.question).toBe(local.question);
            if (local.answer !== saved.answer) expect(kept.answer).toBe(local.answer);
          }
        }
        for (const incoming of remote.cards) {
          if (!baseById.has(incoming.id)) expect(mergedIds).toContain(incoming.id);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe('rebaseHistory', () => {
  const history = (past: EditorState[], present: EditorState, future: EditorState[] = []): UndoHistory<EditorState> => ({
    past,
    present,
    future,
  });

  it('applies the remote change to every entry so undo does not revert it', () => {
    const base = deck({ name: 'B' });
    const before = deck({ name: 'A' });
    const remote = editCard(base, 'c', { answer: 'theirs' });
    const rebased = rebaseHistory(history([before], base), base, remote);
    expect(rebased.present.cards[2].answer).toBe('theirs');
    expect(rebased.past[0].cards[2].answer).toBe('theirs');
    expect(rebased.past[0].name).toBe('A');
    expect(undoHistory.undo(rebased).present.name).toBe('A');
    expect(undoHistory.undo(rebased).present.cards[2].answer).toBe('theirs');
  });

  it('removes a remotely deleted card from every history entry', () => {
    const base = deck();
    const before = editCard(base, 'b', { question: 'older text' });
    const rebased = rebaseHistory(history([before], base, [before]), base, removeCard(base, 'b'));
    expect(ids(rebased.present)).toEqual(['a', 'c']);
    // The entries differed from the present only in the deleted card, so they are gone too.
    expect(rebased.past).toEqual([]);
    expect(rebased.future).toEqual([]);
  });

  it('drops steps that no longer change anything', () => {
    const base = deck({ name: 'B' });
    const rebased = rebaseHistory(history([deck({ name: 'A' })], base), base, deck({ name: 'A' }));
    expect(rebased.present.name).toBe('A');
    expect(rebased.past).toEqual([]);
  });

  it('returns the same history when the saved deck did not change', () => {
    const value = history([deck({ name: 'A' })], deck());
    expect(rebaseHistory(value, deck(), deck())).toBe(value);
  });

  it('property: no two neighbouring entries are equal afterwards', () => {
    fc.assert(
      fc.property(fc.array(stateArb, { maxLength: 4 }), stateArb, fc.array(stateArb, { maxLength: 3 }), stateArb, stateArb, (past, present, future, base, remote) => {
        const rebased = rebaseHistory({ past, present, future }, base, remote);
        const chain = [...rebased.past, rebased.present, ...rebased.future];
        if (editorStatesEqual(base, remote)) return;
        for (let i = 1; i < chain.length; i += 1) {
          expect(editorStatesEqual(chain[i - 1], chain[i])).toBe(false);
        }
      }),
    );
  });
});

describe('undo over the pure operations', () => {
  type Command =
    | { type: 'add'; id: string; after: number }
    | { type: 'edit'; at: number; field: 'question' | 'answer'; text: string }
    | { type: 'remove'; at: number }
    | { type: 'move'; at: number; delta: -1 | 1 }
    | { type: 'shuffle'; seed: number }
    | { type: 'name'; text: string }
    | { type: 'undo' }
    | { type: 'redo' };

  const commandArb: fc.Arbitrary<Command> = fc.oneof(
    fc.record({ type: fc.constant('add' as const), id: fc.uuid(), after: fc.nat(10) }),
    fc.record({ type: fc.constant('edit' as const), at: fc.nat(10), field: fc.constantFrom('question' as const, 'answer' as const), text: textArb }),
    fc.record({ type: fc.constant('remove' as const), at: fc.nat(10) }),
    fc.record({ type: fc.constant('move' as const), at: fc.nat(10), delta: fc.constantFrom(-1 as const, 1 as const) }),
    fc.record({ type: fc.constant('shuffle' as const), seed: fc.nat(1000) }),
    fc.record({ type: fc.constant('name' as const), text: fc.constantFrom('A', 'B', '') }),
    fc.record({ type: fc.constant('undo' as const) }),
    fc.record({ type: fc.constant('redo' as const) }),
  );

  const run = (history: UndoHistory<EditorState>, command: Command): UndoHistory<EditorState> => {
    const state = history.present;
    const target = state.cards.length > 0 ? state.cards[('at' in command ? command.at : 0) % state.cards.length] : undefined;
    const set = (next: EditorState) => undoHistory.set(history, next, 1000, editorStatesEqual);
    switch (command.type) {
      case 'add':
        return set(addCard(state, { id: command.id, question: '', answer: '' }, state.cards[command.after % (state.cards.length + 1)]?.id));
      case 'edit':
        return target ? set(editCard(state, target.id, { [command.field]: command.text })) : history;
      case 'remove':
        return target ? set(removeCard(state, target.id)) : history;
      case 'move':
        return target ? set(moveCard(state, target.id, command.delta)) : history;
      case 'shuffle': {
        let seed = command.seed + 1;
        return set(shuffleCards(state, () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646));
      }
      case 'name':
        return set(setName(state, command.text));
      case 'undo':
        return undoHistory.undo(history);
      case 'redo':
        return undoHistory.redo(history);
    }
  };

  it('property: undoing everything returns the starting deck exactly, and redoing everything the final one', () => {
    fc.assert(
      fc.property(stateArb, fc.array(commandArb, { maxLength: 40 }), (start, commands) => {
        let history = undoHistory.create(start);
        for (const command of commands) history = run(history, command);
        const final = history.present;
        const redoable = history.future.length;

        let rewound = history;
        while (rewound.past.length > 0) rewound = undoHistory.undo(rewound);
        expect(rewound.present).toEqual(start);
        expect(ids(rewound.present)).toEqual(ids(start));

        let replayed = rewound;
        for (let i = 0; i < rewound.future.length - redoable; i += 1) replayed = undoHistory.redo(replayed);
        expect(replayed.present).toEqual(final);
      }),
      { numRuns: 300 },
    );
  });
});
