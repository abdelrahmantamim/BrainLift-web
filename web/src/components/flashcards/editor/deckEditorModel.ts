/**
 * Pure model of the deck editor: the state the editor shows, the operations
 * the student can perform on it, the diff that turns "what is saved" plus
 * "what is on screen" into the smallest list of sync mutations, and the
 * three-way merge that folds another device's change into the undo history.
 *
 * Nothing here touches React, IndexedDB or the network, so every rule can be
 * unit- and property-tested on its own (see __tests__/deckEditorModel.test.ts).
 */
import type { UndoHistory } from '@/hooks/useUndoableState';

export interface EditorCard {
  id: string;
  question: string;
  answer: string;
}

export interface EditorState {
  name: string;
  category: string | null;
  tags: string[];
  cards: EditorCard[];
}

export const EMPTY_EDITOR_STATE: EditorState = Object.freeze({
  name: '',
  category: null,
  tags: [],
  cards: [],
}) as EditorState;

/** One sync mutation. `DeckEditorSession` maps each to exactly one `sync.*` call. */
export type EditorOp =
  | { kind: 'deck.update'; patch: { name?: string; category?: string | null; tags?: string[] } }
  | { kind: 'card.remove'; id: string }
  | { kind: 'card.create'; id: string; question: string; answer: string; afterCardId: string | null }
  | { kind: 'card.update'; id: string; patch: { question?: string; answer?: string } }
  | { kind: 'cards.setOrder'; ids: string[] };

// ───────────────────────────── equality ─────────────────────────────

export function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function sameCard(a: EditorCard, b: EditorCard): boolean {
  return a === b || (a.id === b.id && a.question === b.question && a.answer === b.answer);
}

export function editorStatesEqual(a: EditorState, b: EditorState): boolean {
  if (a === b) return true;
  if (a.name !== b.name || a.category !== b.category || !sameStrings(a.tags, b.tags)) return false;
  if (a.cards.length !== b.cards.length) return false;
  for (let i = 0; i < a.cards.length; i += 1) if (!sameCard(a.cards[i], b.cards[i])) return false;
  return true;
}

// ───────────────────────────── operations ─────────────────────────────
// Every operation returns the SAME object when it changes nothing, so a
// no-op never becomes an undo step.

export function setName(state: EditorState, name: string): EditorState {
  return state.name === name ? state : { ...state, name };
}

export function setCategory(state: EditorState, category: string | null): EditorState {
  const next = category === '' ? null : category;
  return state.category === next ? state : { ...state, category: next };
}

/** Trimmed, without empties, without repeats (case-insensitive; the first spelling wins). */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

export function setTags(state: EditorState, tags: readonly string[]): EditorState {
  const next = normalizeTags(tags);
  return sameStrings(state.tags, next) ? state : { ...state, tags: next };
}

/**
 * `afterId` undefined appends, `null` puts the card first, an id puts it
 * right after that card (appends if the id is gone).
 */
export function addCard(state: EditorState, card: EditorCard, afterId?: string | null): EditorState {
  if (state.cards.some((existing) => existing.id === card.id)) return state;
  const cards = state.cards.slice();
  if (afterId === null) {
    cards.unshift(card);
  } else {
    const index = afterId === undefined ? -1 : cards.findIndex((existing) => existing.id === afterId);
    if (index === -1) cards.push(card);
    else cards.splice(index + 1, 0, card);
  }
  return { ...state, cards };
}

export function editCard(
  state: EditorState,
  id: string,
  patch: { question?: string; answer?: string },
): EditorState {
  const index = state.cards.findIndex((card) => card.id === id);
  if (index === -1) return state;
  const current = state.cards[index];
  const next: EditorCard = {
    id,
    question: patch.question ?? current.question,
    answer: patch.answer ?? current.answer,
  };
  if (sameCard(current, next)) return state;
  const cards = state.cards.slice();
  cards[index] = next;
  return { ...state, cards };
}

export function removeCard(state: EditorState, id: string): EditorState {
  if (!state.cards.some((card) => card.id === id)) return state;
  return { ...state, cards: state.cards.filter((card) => card.id !== id) };
}

export function moveCardTo(state: EditorState, id: string, index: number): EditorState {
  const from = state.cards.findIndex((card) => card.id === id);
  if (from === -1) return state;
  const to = Math.max(0, Math.min(state.cards.length - 1, index));
  if (to === from) return state;
  const cards = state.cards.slice();
  const [card] = cards.splice(from, 1);
  cards.splice(to, 0, card);
  return { ...state, cards };
}

export function moveCard(state: EditorState, id: string, delta: -1 | 1): EditorState {
  const from = state.cards.findIndex((card) => card.id === id);
  if (from === -1) return state;
  return moveCardTo(state, id, from + delta);
}

/**
 * Fisher–Yates. With two or more cards the result always differs from the
 * input, so pressing Shuffle is never a silent no-op.
 */
export function shuffleCards(state: EditorState, random: () => number = Math.random): EditorState {
  if (state.cards.length < 2) return state;
  const cards = state.cards.slice();
  for (let i = cards.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  if (cards.every((card, index) => card === state.cards[index])) {
    [cards[0], cards[1]] = [cards[1], cards[0]];
  }
  return { ...state, cards };
}

// ───────────────────────────── what gets saved ─────────────────────────────

export function isBlankCard(card: EditorCard): boolean {
  return card.question.trim() === '' && card.answer.trim() === '';
}

/**
 * The part of the editor state that is written to the deck.
 *
 * Two things on screen are deliberately not saved yet:
 *  - a row that has never been saved and is still completely empty (a card
 *    with no question and no answer is not a card; the row is kept in the
 *    editor and in its draft, and is saved as soon as anything is typed);
 *  - an empty deck name (a deck must have one; the last saved name stays
 *    until a new one is typed).
 */
export function committableState(target: EditorState, committed: EditorState): EditorState {
  const name = target.name.trim() === '' ? committed.name : target.name;
  const saved = new Set(committed.cards.map((card) => card.id));
  const needsFilter = target.cards.some((card) => isBlankCard(card) && !saved.has(card.id));
  if (name === target.name && !needsFilter) return target;
  return {
    ...target,
    name,
    cards: needsFilter ? target.cards.filter((card) => !isBlankCard(card) || saved.has(card.id)) : target.cards,
  };
}

// ───────────────────────────── diff ─────────────────────────────

/**
 * The smallest list of mutations that turns `committed` into `target`:
 * one deck patch, one remove per vanished card, one create per new card
 * (under the card's own id, placed after its predecessor), one update per
 * changed card and at most one `setOrder`.
 *
 * `applyEditorOps(committed, diffEditorState(committed, target))` is always
 * equal to `target`.
 */
export function diffEditorState(committed: EditorState, target: EditorState): EditorOp[] {
  if (committed === target) return [];
  const ops: EditorOp[] = [];

  const patch: { name?: string; category?: string | null; tags?: string[] } = {};
  if (committed.name !== target.name) patch.name = target.name;
  if (committed.category !== target.category) patch.category = target.category;
  if (!sameStrings(committed.tags, target.tags)) patch.tags = target.tags.slice();
  if (Object.keys(patch).length > 0) ops.push({ kind: 'deck.update', patch });

  if (committed.cards === target.cards) return ops;

  const committedById = new Map(committed.cards.map((card) => [card.id, card]));
  const targetIds = new Set(target.cards.map((card) => card.id));

  const order: string[] = [];
  for (const card of committed.cards) {
    if (targetIds.has(card.id)) order.push(card.id);
    else ops.push({ kind: 'card.remove', id: card.id });
  }

  const updates: EditorOp[] = [];
  let previousId: string | null = null;
  for (const card of target.cards) {
    const saved = committedById.get(card.id);
    if (!saved) {
      ops.push({
        kind: 'card.create',
        id: card.id,
        question: card.question,
        answer: card.answer,
        afterCardId: previousId,
      });
      // Mirrors what the create does to the saved order, so the final
      // comparison below knows whether a setOrder is still needed.
      order.splice(previousId === null ? 0 : order.indexOf(previousId) + 1, 0, card.id);
    } else if (!sameCard(saved, card)) {
      const cardPatch: { question?: string; answer?: string } = {};
      if (saved.question !== card.question) cardPatch.question = card.question;
      if (saved.answer !== card.answer) cardPatch.answer = card.answer;
      updates.push({ kind: 'card.update', id: card.id, patch: cardPatch });
    }
    previousId = card.id;
  }
  ops.push(...updates);

  const targetOrder = target.cards.map((card) => card.id);
  if (!sameStrings(order, targetOrder)) ops.push({ kind: 'cards.setOrder', ids: targetOrder });

  return ops;
}

/** What one mutation does to the saved deck. Mirrors the `sync` contract. */
export function applyEditorOp(state: EditorState, op: EditorOp): EditorState {
  switch (op.kind) {
    case 'deck.update': {
      let next = state;
      if (op.patch.name !== undefined) next = setName(next, op.patch.name);
      if (op.patch.category !== undefined) next = setCategory(next, op.patch.category);
      if (op.patch.tags !== undefined && !sameStrings(next.tags, op.patch.tags)) {
        next = { ...next, tags: op.patch.tags.slice() };
      }
      return next;
    }
    case 'card.remove':
      return removeCard(state, op.id);
    case 'card.create':
      return addCard(state, { id: op.id, question: op.question, answer: op.answer }, op.afterCardId);
    case 'card.update':
      return editCard(state, op.id, op.patch);
    case 'cards.setOrder': {
      // Ids that are not in the deck are ignored; cards the list does not
      // mention keep their relative order after the ones it does.
      const byId = new Map(state.cards.map((card) => [card.id, card]));
      const mentioned = new Set<string>();
      const cards: EditorCard[] = [];
      for (const id of op.ids) {
        const card = byId.get(id);
        if (card && !mentioned.has(id)) {
          mentioned.add(id);
          cards.push(card);
        }
      }
      for (const card of state.cards) if (!mentioned.has(card.id)) cards.push(card);
      if (cards.every((card, index) => card === state.cards[index])) return state;
      return { ...state, cards };
    }
  }
}

export function applyEditorOps(state: EditorState, ops: readonly EditorOp[]): EditorState {
  return ops.reduce(applyEditorOp, state);
}

/**
 * Whether the deck as stored already shows the effect of `op`. Used after a
 * crash to decide if the mutation that was in flight had landed.
 */
export function opAppearsApplied(store: EditorState, op: EditorOp): boolean {
  switch (op.kind) {
    case 'deck.update':
      return (
        (op.patch.name === undefined || store.name === op.patch.name) &&
        (op.patch.category === undefined || store.category === op.patch.category) &&
        (op.patch.tags === undefined || sameStrings(store.tags, op.patch.tags))
      );
    case 'card.remove':
      return !store.cards.some((card) => card.id === op.id);
    case 'card.create':
      return store.cards.some((card) => card.id === op.id);
    case 'card.update': {
      const card = store.cards.find((candidate) => candidate.id === op.id);
      return (
        !!card &&
        (op.patch.question === undefined || card.question === op.patch.question) &&
        (op.patch.answer === undefined || card.answer === op.patch.answer)
      );
    }
    case 'cards.setOrder': {
      const present = new Set(store.cards.map((card) => card.id));
      const wanted = op.ids.filter((id) => present.has(id));
      const mentioned = new Set(wanted);
      const actual = store.cards.map((card) => card.id).filter((id) => mentioned.has(id));
      return sameStrings(actual, wanted);
    }
  }
}

// ───────────────────────────── merging another device's change ─────────────────────────────

function mergeTags(snapshot: string[], base: string[], remote: string[]): string[] {
  if (sameStrings(base, remote)) return snapshot;
  if (sameStrings(snapshot, base)) return remote;
  const baseSet = new Set(base);
  const remoteSet = new Set(remote);
  const merged = snapshot.filter((tag) => !(baseSet.has(tag) && !remoteSet.has(tag)));
  for (const tag of remote) if (!baseSet.has(tag) && !merged.includes(tag)) merged.push(tag);
  return sameStrings(merged, snapshot) ? snapshot : merged;
}

export interface RebaseOptions {
  /**
   * Keep a card that the other device removed when this snapshot has its own
   * unsaved text for it. True for the state on screen, false for history
   * entries (undo must not bring back what another device deleted).
   */
  keepLocalEdits?: boolean;
  /** Cards that are never dropped, whatever the other device did (the one being typed in). */
  protectCardIds?: ReadonlySet<string>;
}

/**
 * Three-way merge of one editor snapshot. `base` is the deck as the editor
 * last knew it was saved, `remote` is the deck as it is saved now. For every
 * field and every card: where the snapshot still equals `base` it takes the
 * new value; where the snapshot has its own value it keeps it.
 */
export function rebaseState(
  snapshot: EditorState,
  base: EditorState,
  remote: EditorState,
  options: RebaseOptions = {},
): EditorState {
  if (editorStatesEqual(base, remote)) return snapshot;

  const name = snapshot.name === base.name ? remote.name : snapshot.name;
  const category = snapshot.category === base.category ? remote.category : snapshot.category;
  const tags = mergeTags(snapshot.tags, base.tags, remote.tags);

  const baseById = new Map(base.cards.map((card) => [card.id, card]));
  const remoteById = new Map(remote.cards.map((card) => [card.id, card]));

  let cards = snapshot.cards;
  let cardsChanged = false;

  // 1. Cards the other device removed.
  const afterRemovals = cards.filter((card) => {
    const saved = baseById.get(card.id);
    if (!saved || remoteById.has(card.id)) return true;
    if (options.protectCardIds?.has(card.id)) return true;
    return !!options.keepLocalEdits && !sameCard(card, saved);
  });
  if (afterRemovals.length !== cards.length) {
    cards = afterRemovals;
    cardsChanged = true;
  }

  // 2. Cards the other device edited — per field.
  const afterEdits = cards.map((card) => {
    const saved = baseById.get(card.id);
    const incoming = remoteById.get(card.id);
    if (!saved || !incoming) return card;
    const question = card.question === saved.question ? incoming.question : card.question;
    const answer = card.answer === saved.answer ? incoming.answer : card.answer;
    if (question === card.question && answer === card.answer) return card;
    cardsChanged = true;
    return { id: card.id, question, answer };
  });
  cards = afterEdits;

  // 3. A reorder on the other device is taken only when this snapshot still
  //    has the saved order; cards that exist only here keep their slots.
  const baseOrder = base.cards.filter((card) => remoteById.has(card.id)).map((card) => card.id);
  const remoteOrder = remote.cards.filter((card) => baseById.has(card.id)).map((card) => card.id);
  if (!sameStrings(baseOrder, remoteOrder)) {
    const shared = new Set(baseOrder);
    const here = cards.filter((card) => shared.has(card.id));
    const hereIds = new Set(here.map((card) => card.id));
    const hereOrder = here.map((card) => card.id);
    if (
      sameStrings(
        hereOrder,
        baseOrder.filter((id) => hereIds.has(id)),
      )
    ) {
      const byId = new Map(here.map((card) => [card.id, card]));
      const replacement = remoteOrder.filter((id) => hereIds.has(id)).map((id) => byId.get(id)!);
      let next = 0;
      const reordered = cards.map((card) => (shared.has(card.id) ? replacement[next++] : card));
      if (!reordered.every((card, index) => card === cards[index])) {
        cards = reordered;
        cardsChanged = true;
      }
    }
  }

  // 4. Cards the other device added go after the card they follow there.
  let withAdditions: EditorCard[] | null = null;
  for (let i = 0; i < remote.cards.length; i += 1) {
    const incoming = remote.cards[i];
    if (baseById.has(incoming.id)) continue;
    const list: EditorCard[] = withAdditions ?? cards;
    if (list.some((card) => card.id === incoming.id)) continue;
    let insertAt = 0;
    for (let j = i - 1; j >= 0; j -= 1) {
      const at = list.findIndex((card) => card.id === remote.cards[j].id);
      if (at !== -1) {
        insertAt = at + 1;
        break;
      }
    }
    withAdditions = list.slice();
    withAdditions.splice(insertAt, 0, incoming);
  }
  if (withAdditions) {
    cards = withAdditions;
    cardsChanged = true;
  }

  if (name === snapshot.name && category === snapshot.category && tags === snapshot.tags && !cardsChanged) {
    return snapshot;
  }
  return { name, category, tags, cards: cardsChanged ? cards : snapshot.cards };
}

/**
 * Applies `rebaseState` to every entry of an undo history, so that undo and
 * redo keep working after another device changed the deck and never revert
 * that device's change by accident. Entries that became identical to their
 * neighbour are dropped (they would be undo steps that do nothing).
 */
export function rebaseHistory(
  history: UndoHistory<EditorState>,
  base: EditorState,
  remote: EditorState,
  protectCardIds?: ReadonlySet<string>,
): UndoHistory<EditorState> {
  if (editorStatesEqual(base, remote)) return history;

  const present = rebaseState(history.present, base, remote, { keepLocalEdits: true, protectCardIds });

  const past: EditorState[] = [];
  for (const entry of history.past) {
    const rebased = rebaseState(entry, base, remote, { protectCardIds });
    if (past.length > 0 && editorStatesEqual(past[past.length - 1], rebased)) continue;
    past.push(rebased);
  }
  while (past.length > 0 && editorStatesEqual(past[past.length - 1], present)) past.pop();

  const future: EditorState[] = [];
  let previous = present;
  for (const entry of history.future) {
    const rebased = rebaseState(entry, base, remote, { protectCardIds });
    if (editorStatesEqual(previous, rebased)) continue;
    future.push(rebased);
    previous = rebased;
  }

  return { past, present, future };
}
