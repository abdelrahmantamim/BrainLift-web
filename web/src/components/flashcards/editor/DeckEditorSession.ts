/**
 * The deck editor's engine, independent of React.
 *
 * It owns three things and keeps them consistent:
 *   history    what the student sees, with undo/redo (snapshots);
 *   pending    the text being typed right now, not yet an undo step;
 *   committed  the deck as this editor knows it is saved in the local store.
 *
 * Saving is a single serialized loop ("pump"). Each pass diffs `committed`
 * against the LATEST state on screen and issues the minimal `sync` calls one
 * at a time, so Undo/Redo/Shuffle can be pressed faster than saves finish
 * without a save ever being dropped, reordered or applied twice.
 *
 * The whole thing is written to the draft `deck-edit:<deckId>` before any
 * mutation is issued, so a reload or crash restores the editor, its undo
 * history and the half-typed text, and knows exactly how far saving got.
 */
import { undoHistory, type UndoHistory } from '@/hooks/useUndoableState';
import type { Card, Deck, SyncApi } from '@/sync/contract';
import {
  EMPTY_EDITOR_STATE,
  addCard,
  applyEditorOp,
  committableState,
  diffEditorState,
  editCard,
  editorStatesEqual,
  moveCard,
  moveCardTo,
  opAppearsApplied,
  rebaseHistory,
  removeCard,
  setCategory,
  setName,
  setTags,
  shuffleCards,
  type EditorOp,
  type EditorState,
} from './deckEditorModel';

/** The part of the `sync` API the editor uses. */
export interface EditorBackend {
  decks: Pick<SyncApi['decks'], 'get' | 'update'>;
  cards: Pick<SyncApi['cards'], 'create' | 'update' | 'remove' | 'setOrder' | 'list'>;
  drafts: SyncApi['drafts'];
}

export type PendingTarget = { kind: 'name' } | { kind: 'card'; cardId: string; field: 'question' | 'answer' };

export interface PendingEdit {
  target: PendingTarget;
  value: string;
}

export interface DeckEditDraft {
  v: 1;
  history: UndoHistory<EditorState>;
  /** The deck as the editor knew it was saved when this draft was written. */
  committed: EditorState;
  /** The mutations that were being sent, if any. After a crash each may or may not have landed. */
  inFlightOps: EditorOp[] | null;
  pending: PendingEdit | null;
}

export interface DeckEditorSnapshot {
  status: 'loading' | 'ready' | 'missing';
  history: UndoHistory<EditorState>;
  pending: PendingEdit | null;
  /** True while something on screen is not yet in the local store. */
  saving: boolean;
  /** Set when the last save attempt failed (it is retried). */
  error: string | null;
}

export interface DeckEditorOptions {
  /** How long typing may pause before the burst becomes one undo step. Non-finite disables the timer. */
  pauseMs?: number;
  historyLimit?: number;
  newId?: () => string;
  random?: () => number;
  /** First retry delay after a failed save; doubles up to 30 s. */
  retryMs?: number;
}

export const deckEditDraftKey = (deckId: string): string => `deck-edit:${deckId}`;

const DEFAULT_PAUSE_MS = 700;
const DEFAULT_HISTORY_LIMIT = 100;
const MAX_RETRY_MS = 30_000;
const MAX_REPLANS = 3;
const MAX_STALE_RETRIES = 3;

/** The sync layer refusing a mutation because its target is not in the state the editor assumed. */
function isStaleTarget(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'not_found' || code === 'invalid';
}

const sameOps = (a: readonly EditorOp[], b: readonly EditorOp[]): boolean =>
  a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

function sameTarget(a: PendingTarget, b: PendingTarget): boolean {
  if (a.kind === 'name' || b.kind === 'name') return a.kind === b.kind;
  return a.cardId === b.cardId && a.field === b.field;
}

export function applyPendingEdit(state: EditorState, pending: PendingEdit): EditorState {
  if (pending.target.kind === 'name') return setName(state, pending.value);
  return editCard(state, pending.target.cardId, { [pending.target.field]: pending.value });
}

function isEditorState(value: unknown): value is EditorState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as EditorState;
  return (
    typeof state.name === 'string' &&
    (state.category === null || typeof state.category === 'string') &&
    Array.isArray(state.tags) &&
    state.tags.every((tag) => typeof tag === 'string') &&
    Array.isArray(state.cards) &&
    state.cards.every(
      (card) =>
        typeof card === 'object' &&
        card !== null &&
        typeof card.id === 'string' &&
        typeof card.question === 'string' &&
        typeof card.answer === 'string',
    )
  );
}

export function isDeckEditDraft(value: unknown): value is DeckEditDraft {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as DeckEditDraft;
  if (draft.v !== 1 || typeof draft.history !== 'object' || draft.history === null) return false;
  const { past, present, future } = draft.history;
  if (!Array.isArray(past) || !Array.isArray(future)) return false;
  if (!isEditorState(present) || !past.every(isEditorState) || !future.every(isEditorState)) return false;
  if (!isEditorState(draft.committed)) return false;
  if (draft.pending !== null && draft.pending !== undefined) {
    const { target, value: text } = draft.pending;
    if (typeof text !== 'string' || typeof target !== 'object' || target === null) return false;
    if (target.kind !== 'name' && !(target.kind === 'card' && typeof target.cardId === 'string')) return false;
  }
  return true;
}

function defaultNewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // RFC 4122 v4 from getRandomValues, for the few browsers without randomUUID.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Could not save';
}

export class DeckEditorSession {
  readonly deckId: string;

  private readonly backend: EditorBackend;
  private readonly pauseMs: number;
  private readonly historyLimit: number;
  private readonly newId: () => string;
  private readonly random: () => number;
  private readonly retryBaseMs: number;

  private status: DeckEditorSnapshot['status'] = 'loading';
  private history: UndoHistory<EditorState> = undoHistory.create(EMPTY_EDITOR_STATE);
  private committed: EditorState = EMPTY_EDITOR_STATE;
  private inFlightOps: EditorOp[] | null = null;
  private pending: PendingEdit | null = null;
  private error: string | null = null;

  /** Citations are not edited here, but a card brought back by Undo must keep its own. */
  private readonly citations = new Map<string, string | null>();

  private readonly listeners = new Set<() => void>();
  private snapshot: DeckEditorSnapshot;

  private loading: Promise<void> | null = null;
  private pumping = false;
  private pumpRun: Promise<void> = Promise.resolve();
  private reconcileRequested = false;

  private draftWrites = 0;
  private lastDraftWrite: Promise<void> = Promise.resolve();

  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay: number;
  /** Set by finish() and dispose(): nothing is written after that. */
  private closed = false;

  constructor(deckId: string, backend: EditorBackend, options: DeckEditorOptions = {}) {
    this.deckId = deckId;
    this.backend = backend;
    this.pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.newId = options.newId ?? defaultNewId;
    this.random = options.random ?? Math.random;
    this.retryBaseMs = options.retryMs ?? 2000;
    this.retryDelay = this.retryBaseMs;
    this.snapshot = this.buildSnapshot();
  }

  // ───────────────────────────── observing ─────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): DeckEditorSnapshot => this.snapshot;

  /** The deck as this editor knows it is saved. For tests and diagnostics. */
  getCommitted(): EditorState {
    return this.committed;
  }

  /** The state on screen, including text that is still being typed. */
  getVisibleState(): EditorState {
    return this.pending ? applyPendingEdit(this.history.present, this.pending) : this.history.present;
  }

  private buildSnapshot(): DeckEditorSnapshot {
    const unsaved =
      this.status === 'ready' &&
      (this.pending !== null ||
        this.pumping ||
        this.plan().length > 0);
    return {
      status: this.status,
      history: this.history,
      pending: this.pending,
      saving: unsaved,
      error: this.error,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) listener();
  }

  // ───────────────────────────── loading ─────────────────────────────

  /** Reads the draft and the saved deck. Safe to call more than once. */
  load(): Promise<void> {
    if (!this.loading) {
      this.loading = this.runLoad().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async runLoad(): Promise<void> {
    let draft: unknown;
    let store: EditorState | null;
    try {
      [draft, store] = await Promise.all([
        this.backend.drafts.get<DeckEditDraft>(deckEditDraftKey(this.deckId)).catch(() => undefined),
        this.readStore(),
      ]);
    } catch (error) {
      this.error = errorMessage(error);
      this.status = 'missing';
      this.emit();
      return;
    }
    if (this.closed) return;
    if (!store) {
      this.status = 'missing';
      this.emit();
      return;
    }

    if (isDeckEditDraft(draft)) {
      // The draft says where saving had got to. If mutations were in flight
      // when the tab died, look at the deck to see which of them landed; what
      // then still differs from the draft's idea of the deck came from
      // somewhere else and is merged like any other device's change.
      const saved = store;
      const base = (draft.inFlightOps ?? []).reduce(
        (state, op) => (opAppearsApplied(saved, op) ? applyEditorOp(state, op) : state),
        draft.committed,
      );
      const pending = draft.pending ?? null;
      this.history = rebaseHistory(draft.history, base, store, this.protectedCards(pending));
      this.pending = pending;
    } else {
      this.history = undoHistory.create(store);
      this.pending = null;
    }
    this.committed = store;
    this.inFlightOps = null;
    this.error = null;
    this.status = 'ready';

    if (this.pending) {
      // Text that was typed but had not become an undo step when the tab
      // closed: nobody is typing now, so it becomes one (and is saved).
      this.flushPending();
    } else {
      this.emit();
      void this.pump();
    }
  }

  private async readStore(): Promise<EditorState | null> {
    const deck: Deck | null = await this.backend.decks.get(this.deckId);
    if (!deck) return null;
    const cards: Card[] = await this.backend.cards.list(this.deckId);
    const ordered = cards
      .map((card, index) => ({ card, index }))
      .sort((a, b) => a.card.position - b.card.position || a.index - b.index)
      .map(({ card }) => card);
    for (const card of ordered) this.citations.set(card.id, card.citation ?? null);
    return {
      name: deck.name ?? '',
      category: deck.category ?? null,
      tags: Array.isArray(deck.tags) ? deck.tags.slice() : [],
      cards: ordered.map((card) => ({ id: card.id, question: card.question ?? '', answer: card.answer ?? '' })),
    };
  }

  /**
   * Tell the editor the local store changed (the live hooks re-rendered).
   * It re-reads the deck between saves; anything that is not its own doing
   * is merged into the history.
   */
  notifyStoreChanged(): void {
    if (this.closed) return;
    if (this.status === 'missing') {
      void this.load();
      return;
    }
    this.reconcileRequested = true;
    if (this.status === 'ready') void this.pump();
  }

  // ───────────────────────────── editing ─────────────────────────────

  /** A keystroke in a text field. Becomes one undo step when the burst ends. */
  type(target: PendingTarget, value: string): void {
    if (this.status !== 'ready' || this.closed) return;
    if (this.pending && !sameTarget(this.pending.target, target)) this.flushPending();
    this.pending = { target, value };
    this.armPauseTimer();
    void this.persistDraft();
    this.emit();
  }

  /** Ends the current typing burst (blur, pause, or any other action). */
  flushPending(): void {
    this.clearPauseTimer();
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    const next = applyPendingEdit(this.history.present, pending);
    this.history = undoHistory.set(this.history, next, this.historyLimit, editorStatesEqual);
    this.changed();
  }

  private step(change: (state: EditorState) => EditorState): void {
    if (this.status !== 'ready' || this.closed) return;
    this.flushPending();
    const next = change(this.history.present);
    const history = undoHistory.set(this.history, next, this.historyLimit, editorStatesEqual);
    if (history === this.history) return;
    this.history = history;
    this.changed();
  }

  setCategory(category: string | null): void {
    this.step((state) => setCategory(state, category));
  }

  setTags(tags: readonly string[]): void {
    this.step((state) => setTags(state, tags));
  }

  /** Adds an empty card (last, or after `afterId`) and returns its id. */
  addCard(afterId?: string | null): string | null {
    if (this.status !== 'ready' || this.closed) return null;
    const id = this.newId();
    this.step((state) => addCard(state, { id, question: '', answer: '' }, afterId));
    return id;
  }

  removeCard(id: string): void {
    this.step((state) => removeCard(state, id));
  }

  moveCard(id: string, delta: -1 | 1): void {
    this.step((state) => moveCard(state, id, delta));
  }

  moveCardTo(id: string, index: number): void {
    this.step((state) => moveCardTo(state, id, index));
  }

  shuffle(): void {
    this.step((state) => shuffleCards(state, this.random));
  }

  undo(): void {
    if (this.status !== 'ready' || this.closed) return;
    // Text still being typed becomes a step first, so Undo takes back exactly that text.
    this.flushPending();
    const history = undoHistory.undo(this.history);
    if (history === this.history) return;
    this.history = history;
    this.changed();
  }

  redo(): void {
    if (this.status !== 'ready' || this.closed) return;
    this.flushPending();
    const history = undoHistory.redo(this.history);
    if (history === this.history) return;
    this.history = history;
    this.changed();
  }

  private changed(): void {
    void this.persistDraft();
    this.emit();
    void this.pump();
  }

  private protectedCards(pending: PendingEdit | null): ReadonlySet<string> | undefined {
    return pending && pending.target.kind === 'card' ? new Set([pending.target.cardId]) : undefined;
  }

  private armPauseTimer(): void {
    this.clearPauseTimer();
    if (!Number.isFinite(this.pauseMs)) return;
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = null;
      this.flushPending();
    }, this.pauseMs);
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer !== null) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
  }

  // ───────────────────────────── draft ─────────────────────────────

  private draftValue(): DeckEditDraft {
    return {
      v: 1,
      history: this.history,
      committed: this.committed,
      inFlightOps: this.inFlightOps,
      pending: this.pending,
    };
  }

  /**
   * Hands the current editor to the drafts store. The store keeps the latest
   * value per key, so calls made in order are stored in order; the returned
   * promise settles when THIS value (or a newer one) is durable.
   */
  private persistDraft(): Promise<void> {
    if (this.closed || this.status !== 'ready') return Promise.resolve();
    let write: Promise<void>;
    try {
      write = this.backend.drafts.set(deckEditDraftKey(this.deckId), this.draftValue());
    } catch (error) {
      write = Promise.reject(error);
    }
    this.draftWrites += 1;
    // The draft is a convenience; a failed write must not stop the deck itself being saved.
    const settled = write
      .catch(() => undefined)
      .then(() => {
        this.draftWrites -= 1;
      });
    this.lastDraftWrite = settled;
    return settled;
  }

  // ───────────────────────────── saving ─────────────────────────────

  private pump(): Promise<void> {
    if (!this.pumping) this.pumpRun = this.runPump();
    return this.pumpRun;
  }

  private async runPump(): Promise<void> {
    this.pumping = true;
    this.clearRetryTimer();
    let replans = 0;
    let staleRetries = 0;
    try {
      for (;;) {
        if (this.status !== 'ready' || this.closed) break;

        if (this.reconcileRequested) {
          this.reconcileRequested = false;
          await this.reconcile();
          continue;
        }

        const ops = this.plan();
        if (ops.length === 0) {
          if (this.inFlightOps !== null) {
            this.inFlightOps = null;
            void this.persistDraft();
          }
          break;
        }

        // Write-ahead: the draft records what is about to be sent before any
        // of it is sent, so a crash mid-save can tell its own half-finished
        // work from another device's change.
        this.inFlightOps = ops;
        await this.persistDraft();
        if (this.closed) break;

        // The student may have moved on while the draft was being written
        // (Undo right after a change, say). Plan again rather than send work
        // that is already out of date — but only a few times in a row, so
        // that someone who never pauses still gets saved.
        if (replans < MAX_REPLANS && !sameOps(ops, this.plan())) {
          replans += 1;
          continue;
        }
        replans = 0;

        let stale = false;
        for (const op of ops) {
          try {
            await this.execute(op);
          } catch (error) {
            // "That card no longer exists" / "already exists": the deck moved
            // under us (another tab or device). Look at it again and re-plan,
            // quietly — it is only an error if it keeps happening.
            if (isStaleTarget(error) && staleRetries < MAX_STALE_RETRIES) {
              staleRetries += 1;
              stale = true;
              break;
            }
            throw error;
          }
          this.committed = applyEditorOp(this.committed, op);
        }
        this.inFlightOps = null;
        if (stale) {
          this.reconcileRequested = true;
          continue;
        }
        staleRetries = 0;
        void this.persistDraft();
        this.error = null;
        this.retryDelay = this.retryBaseMs;
      }
    } catch (error) {
      // Unknown whether the mutation landed: re-read the deck before the retry.
      this.inFlightOps = null;
      this.error = errorMessage(error);
      this.reconcileRequested = true;
      this.scheduleRetry();
    } finally {
      this.pumping = false;
      this.emit();
    }
  }

  /** The mutations that would bring the saved deck up to what is on screen now. */
  private plan(): EditorOp[] {
    return diffEditorState(this.committed, committableState(this.history.present, this.committed));
  }

  private async execute(op: EditorOp): Promise<void> {
    const { decks, cards } = this.backend;
    switch (op.kind) {
      case 'deck.update':
        await decks.update(this.deckId, op.patch);
        return;
      case 'card.remove':
        await cards.remove(op.id);
        return;
      case 'card.create':
        // The ORIGINAL id: this is what lets the sync layer restore a card
        // that Undo brings back, schedule included, instead of making a twin.
        await cards.create(
          this.deckId,
          { question: op.question, answer: op.answer, citation: this.citations.get(op.id) ?? null },
          { id: op.id, afterCardId: op.afterCardId },
        );
        return;
      case 'card.update':
        await cards.update(op.id, op.patch);
        return;
      case 'cards.setOrder':
        await cards.setOrder(this.deckId, op.ids);
        return;
    }
  }

  private async reconcile(): Promise<void> {
    const store = await this.readStore();
    if (this.closed) return;
    if (!store) {
      // Deleted (here or on another device). The draft keeps the history in
      // case the deck comes back; the screen says the deck is gone.
      this.status = 'missing';
      this.emit();
      return;
    }
    if (editorStatesEqual(store, this.committed)) return;
    this.history = rebaseHistory(this.history, this.committed, store, this.protectedCards(this.pending));
    this.committed = store;
    void this.persistDraft();
    this.emit();
  }

  private scheduleRetry(): void {
    this.clearRetryTimer();
    if (this.closed) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(MAX_RETRY_MS, this.retryDelay * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.pump();
    }, delay);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** Try again now instead of waiting for the retry timer. */
  retry(): void {
    if (this.status === 'ready' && !this.closed) void this.pump();
  }

  /** Resolves when nothing is being saved or written. Does not wait for a scheduled retry. */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (this.loading) await this.loading;
      else if (this.pumping) await this.pumpRun;
      else if (this.draftWrites > 0) await this.lastDraftWrite;
      else return;
    }
  }

  /** True when the last save failed and a retry is waiting. */
  hasFailed(): boolean {
    return this.error !== null;
  }

  // ───────────────────────────── ending ─────────────────────────────

  /**
   * "Done": save everything, then remove the draft (and with it the undo
   * history). Returns false if something could not be saved, in which case
   * the draft is kept.
   */
  async finish(): Promise<boolean> {
    this.flushPending();
    await this.whenIdle();
    if (this.error !== null || this.status !== 'ready') return this.status === 'missing';
    if (this.plan().length > 0) return false;
    this.closed = true;
    this.clearRetryTimer();
    try {
      await this.backend.drafts.remove(deckEditDraftKey(this.deckId));
    } catch {
      // Nothing to do: a stale draft is merged against the saved deck when it is next opened.
    }
    return true;
  }

  /** Stop without saving anything further (the draft stays). */
  dispose(): void {
    this.closed = true;
    this.clearPauseTimer();
    this.clearRetryTimer();
    this.listeners.clear();
  }

  isClosed(): boolean {
    return this.closed;
  }
}

// ───────────────────────────── one session per open deck ─────────────────────────────

interface Entry {
  session: DeckEditorSession;
  refs: number;
}

const sessions = new Map<string, Entry>();

/**
 * Returns the live session for a deck, creating it when needed. A session
 * outlives the component that opened it until its saves have finished, so
 * leaving the page mid-save loses nothing, and StrictMode's mount → unmount
 * → mount gets the same session back.
 */
export function acquireDeckEditorSession(
  deckId: string,
  backend: EditorBackend,
  options?: DeckEditorOptions,
): DeckEditorSession {
  let entry = sessions.get(deckId);
  if (!entry || entry.session.isClosed()) {
    entry = { session: new DeckEditorSession(deckId, backend, options), refs: 0 };
    sessions.set(deckId, entry);
    void entry.session.load();
  }
  entry.refs += 1;
  return entry.session;
}

export function releaseDeckEditorSession(session: DeckEditorSession): void {
  const entry = sessions.get(session.deckId);
  if (!entry || entry.session !== session) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;
  // Leaving the page ends the typing burst; the save loop carries on.
  session.flushPending();
  void session.whenIdle().then(() => {
    if (entry.refs === 0 && sessions.get(session.deckId) === entry) {
      sessions.delete(session.deckId);
      session.dispose();
    }
  });
}

/** Drops a finished session so the next visit starts from the saved deck. */
export function forgetDeckEditorSession(session: DeckEditorSession): void {
  const entry = sessions.get(session.deckId);
  if (entry && entry.session === session) sessions.delete(session.deckId);
}

/** Test helper. */
export function resetDeckEditorSessions(): void {
  for (const entry of sessions.values()) entry.session.dispose();
  sessions.clear();
}
