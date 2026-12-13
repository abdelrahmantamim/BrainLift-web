/**
 * The sync engine core (spec §2, §4, §9): outbox, local views, push / pull,
 * conflict cache, attention list and status for ONE user's database.
 *
 * Framework-free. It talks to IndexedDB, the network and the browser only
 * through the `SyncStorage`, `SyncTransport` and `SyncPlatform` seams, so the
 * same code runs in a tab and in a Node test.
 *
 * How state is kept: a full in-memory mirror of the database serves every
 * read synchronously. Every change is computed against that mirror INSIDE a
 * read-write IndexedDB transaction that first checks a revision counter; if
 * another tab has written since, the mirror is reloaded in the same
 * transaction before the change is computed. The mirror is replaced only
 * after the transaction has committed, so memory never runs ahead of disk.
 */
import { calculateSpacedRepetition } from '@/utils/spacedRepetition';
import type {
  Card,
  CardPatch,
  ConflictChoice,
  ConflictSection,
  Deck,
  DeckPatch,
  FlashcardSessionInput,
  HistoryEntry,
  Live,
  NewCardInput,
  NewDeckInput,
  NewQuizInput,
  QueuedUpload,
  Quiz,
  QuizAttemptInput,
  QuizPatch,
  QuizQuestion,
  ReviewQuality,
  SyncConflict,
  SyncStatus,
} from './contract';
import { DraftStore } from './drafts';
import {
  CONTENT_FIELDS,
  SCHEDULE_FIELDS,
  allDecks,
  allQuizzes,
  applyEntry,
  cardsOfDeck,
  entityKey,
  keepUntouchedQuestions,
  liveRecord,
  pick,
  rebuildLocals,
  sameJson,
  toCard,
  toQuiz,
  toSyncConflict,
  type ViewContext,
} from './localView';
import { toStorageError } from './storage';
import {
  SyncError,
  TransportError,
  type AttentionEntry,
  type Change,
  type Copy,
  type Data,
  type EntityKind,
  type EntityRecord,
  type HistoryQuery,
  type Op,
  type OutboxEntry,
  type PullResponse,
  type Result,
  type StorageTx,
  type StoreName,
  type SyncChannel,
  type SyncPlatform,
  type SyncStorage,
  type SyncTransport,
  type WireConflict,
} from './types';
import { UploadQueue } from './uploads';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORE_STORES: StoreName[] = ['entities', 'outbox', 'conflicts', 'attention', 'meta'];
const PUSH_BATCH = 100;
const PULL_LIMIT = 500;
const MUTATION_DEBOUNCE_MS = 300;
const PERIODIC_MS = 30_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const LEASE_MS = 30_000;
const VIEW_MAX_AGE_MS = 30_000;

export type SyncOutcome = 'ok' | 'offline' | 'paused' | 'error' | 'busy' | 'stopped';
export type Topic = 'data' | 'status' | 'uploads' | 'drafts';

export interface AttentionItem {
  id: string;
  kind: Op['kind'];
  entity: EntityKind | null;
  entityId: string | null;
  message: string;
  at: number;
}

export interface EngineOptions {
  userId: string;
  storage: SyncStorage;
  transport: SyncTransport;
  platform: SyncPlatform;
  deviceId: string;
  deviceLabel: string;
  /** False in tests that drive `syncNow()` themselves: no timers, no event triggers. */
  autoSync?: boolean;
  /** Called (in every tab) when a queued file reached the server. */
  onUploaded?: () => void;
}

interface Meta {
  rev: number;
  seq: number;
  cursor: number;
  lastSyncedAt: number | null;
}

interface State {
  entities: Map<string, EntityRecord>;
  outbox: OutboxEntry[];
  conflicts: Map<string, WireConflict>;
  attention: AttentionEntry[];
  meta: Meta;
}

function emptyState(): State {
  return { entities: new Map(), outbox: [], conflicts: new Map(), attention: [], meta: { rev: 0, seq: 0, cursor: 0, lastSyncedAt: null } };
}

async function loadState(tx: StorageTx): Promise<State> {
  const [entities, outbox, conflicts, attention, rev, seq, cursor, lastSyncedAt] = await Promise.all([
    tx.getAll<EntityRecord>('entities'),
    tx.getAll<OutboxEntry>('outbox'),
    tx.getAll<WireConflict>('conflicts'),
    tx.getAll<AttentionEntry>('attention'),
    tx.get<number>('meta', 'rev'),
    tx.get<number>('meta', 'seq'),
    tx.get<number>('meta', 'cursor'),
    tx.get<number | null>('meta', 'lastSyncedAt'),
  ]);
  return {
    entities: new Map(entities.map((record) => [record.key, record])),
    outbox: outbox.sort((a, b) => a.seq - b.seq),
    conflicts: new Map(conflicts.map((conflict) => [conflict.id, conflict])),
    attention: attention.sort((a, b) => a.at - b.at),
    meta: { rev: rev ?? 0, seq: seq ?? 0, cursor: cursor ?? 0, lastSyncedAt: lastSyncedAt ?? null },
  };
}

/** A copy of the state that one transaction changes, remembering exactly what it touched. */
class Draft {
  readonly entities: Map<string, EntityRecord>;
  outbox: OutboxEntry[];
  readonly conflicts: Map<string, WireConflict>;
  attention: AttentionEntry[];
  readonly meta: Meta;

  private readonly touchedEntities = new Set<string>();
  private readonly touchedOutbox = new Set<number>();
  private readonly touchedConflicts = new Set<string>();
  private readonly touchedAttention = new Set<string>();
  private readonly metaBefore: Meta;

  constructor(base: State) {
    this.entities = new Map(base.entities);
    this.outbox = base.outbox.slice();
    this.conflicts = new Map(base.conflicts);
    this.attention = base.attention.slice();
    this.meta = { ...base.meta };
    this.metaBefore = base.meta;
  }

  putRecord(record: EntityRecord): void {
    if (!record.server && !record.local) this.entities.delete(record.key);
    else this.entities.set(record.key, record);
    this.touchedEntities.add(record.key);
  }

  deleteRecord(key: string): void {
    if (this.entities.delete(key)) this.touchedEntities.add(key);
  }

  setLocal(key: string, local: Copy | null): void {
    const existing = this.entities.get(key);
    if (!existing) {
      if (!local) return;
      const separator = key.indexOf(':');
      this.putRecord({ key, entity: key.slice(0, separator) as EntityKind, id: key.slice(separator + 1), server: null, local });
      return;
    }
    if (existing.local === local) return;
    this.putRecord({ ...existing, local });
  }

  addOutbox(entry: OutboxEntry): void {
    this.outbox.push(entry);
    this.touchedOutbox.add(entry.seq);
  }

  replaceOutbox(entry: OutboxEntry): void {
    this.outbox = this.outbox.map((existing) => (existing.seq === entry.seq ? entry : existing));
    this.touchedOutbox.add(entry.seq);
  }

  removeOutbox(seq: number): void {
    this.outbox = this.outbox.filter((entry) => entry.seq !== seq);
    this.touchedOutbox.add(seq);
  }

  putConflict(conflict: WireConflict): void {
    this.conflicts.set(conflict.id, conflict);
    this.touchedConflicts.add(conflict.id);
  }

  deleteConflict(id: string): void {
    if (this.conflicts.delete(id)) this.touchedConflicts.add(id);
  }

  putAttention(entry: AttentionEntry): void {
    this.attention = [...this.attention.filter((existing) => existing.opId !== entry.opId), entry];
    this.touchedAttention.add(entry.opId);
  }

  deleteAttention(opId: string): void {
    this.attention = this.attention.filter((entry) => entry.opId !== opId);
    this.touchedAttention.add(opId);
  }

  get changed(): boolean {
    return (
      this.touchedEntities.size > 0 ||
      this.touchedOutbox.size > 0 ||
      this.touchedConflicts.size > 0 ||
      this.touchedAttention.size > 0 ||
      this.meta.seq !== this.metaBefore.seq ||
      this.meta.cursor !== this.metaBefore.cursor ||
      this.meta.lastSyncedAt !== this.metaBefore.lastSyncedAt
    );
  }

  get changedData(): boolean {
    return this.touchedEntities.size > 0 || this.touchedOutbox.size > 0 || this.touchedConflicts.size > 0 || this.touchedAttention.size > 0;
  }

  flush(tx: StorageTx): void {
    for (const key of this.touchedEntities) {
      const record = this.entities.get(key);
      if (record) tx.put('entities', record);
      else tx.delete('entities', key);
    }
    const outbox = new Map(this.outbox.map((entry) => [entry.seq, entry]));
    for (const seq of this.touchedOutbox) {
      const entry = outbox.get(seq);
      if (entry) tx.put('outbox', entry);
      else tx.delete('outbox', seq);
    }
    for (const id of this.touchedConflicts) {
      const conflict = this.conflicts.get(id);
      if (conflict) tx.put('conflicts', conflict);
      else tx.delete('conflicts', id);
    }
    const attention = new Map(this.attention.map((entry) => [entry.opId, entry]));
    for (const opId of this.touchedAttention) {
      const entry = attention.get(opId);
      if (entry) tx.put('attention', entry);
      else tx.delete('attention', opId);
    }
    tx.put('meta', this.meta.rev, 'rev');
    if (this.meta.seq !== this.metaBefore.seq) tx.put('meta', this.meta.seq, 'seq');
    if (this.meta.cursor !== this.metaBefore.cursor) tx.put('meta', this.meta.cursor, 'cursor');
    if (this.meta.lastSyncedAt !== this.metaBefore.lastSyncedAt) tx.put('meta', this.meta.lastSyncedAt, 'lastSyncedAt');
  }

  toState(): State {
    return { entities: this.entities, outbox: this.outbox, conflicts: this.conflicts, attention: this.attention, meta: this.meta };
  }
}

/** A new card's schedule, the same values the server gives a card that arrives without one: due straight away. */
function newCardSchedule(now: number): Data {
  return { easeFactor: 2.5, interval: 1, repetitions: 0, nextDue: new Date(now).toISOString(), lastReviewed: null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The server's limit for names and titles; checked here so the student is told while they can still fix it. */
const MAX_NAME = 500;

/** The app's four buttons, as the SM-2 quality numbers the store has always sent for them. */
function ratingOf(quality: number): 'again' | 'hard' | 'good' | 'easy' {
  if (quality <= 0) return 'again';
  if (quality <= 2) return 'hard';
  if (quality <= 4) return 'good';
  return 'easy';
}

function requireText(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new SyncError('invalid', message);
  if (value.length > MAX_NAME) throw new SyncError('invalid', `That is too long (${MAX_NAME} characters at most)`);
  return value;
}

function clamp(value: unknown, low: number, high: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : low;
  return Math.min(high, Math.max(low, number));
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));

function between(previous: number | undefined, next: number | undefined): number | null {
  if (previous === undefined && next === undefined) return 1;
  if (previous === undefined) return next! > 0 ? next! / 2 : next! - 1;
  if (next === undefined) return Math.floor(previous) + 1;
  const middle = (previous + next) / 2;
  return previous < middle && middle < next ? middle : null;
}

function emptyData(data: unknown): boolean {
  return !data || typeof data !== 'object' || Object.keys(data as object).length === 0;
}

const NOT_SIGNED_IN = 'You are signed out. Sign in to continue.';

export class Engine {
  readonly userId: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly drafts: DraftStore;
  readonly uploadQueue: UploadQueue;

  private readonly storage: SyncStorage;
  private readonly transport: SyncTransport;
  private readonly platform: SyncPlatform;
  private readonly autoSync: boolean;
  private readonly onUploaded: () => void;
  private readonly instanceId: string;

  private state: State = emptyState();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private stopping = false;

  private readonly listeners: Record<Topic, Set<() => void>> = { data: new Set(), status: new Set(), uploads: new Set(), drafts: new Set() };
  private dataVersion = 0;
  private viewVersion = -1;
  private viewTime = 0;
  private viewContext: ViewContext | null = null;
  private readonly fresh = new Set<string>();
  private readonly stable = new Map<string, unknown>();
  private statusSnapshot: SyncStatus | null = null;

  private browserOnline: boolean;
  private lastAttemptFailed = false;
  private paused = false;
  private failures = 0;
  private initialSyncPending = false;

  private cycle: Promise<SyncOutcome> | null = null;
  private timer: unknown = null;
  private timerDue = 0;
  private periodic: unknown = null;
  private lastOpAt = 0;
  private channel: SyncChannel | null = null;
  private detach: Array<() => void> = [];

  private constructor(options: EngineOptions) {
    this.userId = options.userId;
    this.deviceId = options.deviceId;
    this.deviceLabel = options.deviceLabel;
    this.storage = options.storage;
    this.transport = options.transport;
    this.platform = options.platform;
    this.autoSync = options.autoSync ?? true;
    this.onUploaded = options.onUploaded ?? (() => {});
    this.instanceId = options.platform.uuid();
    this.browserOnline = options.platform.isOnline();
    this.drafts = new DraftStore(
      this.storage,
      this.platform,
      () => this.emit('drafts'),
      (keys) => this.channel?.post({ type: 'drafts', keys }),
    );
    this.uploadQueue = new UploadQueue({
      userId: this.userId,
      storage: this.storage,
      transport: this.transport,
      platform: this.platform,
      canSend: () => !this.closed && !this.stopping && !this.paused && this.isOnline(),
      onChange: () => {
        this.emit('uploads');
        this.emit('status');
      },
      onUploaded: () => {
        this.channel?.post({ type: 'uploaded' });
        this.onUploaded();
      },
      onStalled: (kind) => this.uploadStalled(kind),
      announce: () => this.channel?.post({ type: 'uploads' }),
    });
  }

  /** Opens the user's database, loads it and starts background sync. */
  static async open(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options);
    try {
      await engine.load();
    } catch (error) {
      options.storage.close();
      throw error;
    }
    engine.attach();
    return engine;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  private async load(): Promise<void> {
    this.state = await this.storage.write(CORE_STORES, async (tx) => {
      const owner = await tx.get<string>('meta', 'owner');
      // The database name already contains the user id; this catches a
      // database that was copied or opened under the wrong name.
      if (owner !== undefined && owner !== this.userId) throw new SyncError('wrong_user', 'This saved data belongs to another account');
      if (owner === undefined) tx.put('meta', this.userId, 'owner');
      return loadState(tx);
    });
    await Promise.all([this.drafts.load(), this.uploadQueue.load()]);
    // A device that holds nothing yet shows "loading" rather than "you have
    // no decks" until its first sync attempt; one that holds unsent work shows it at once.
    this.initialSyncPending = this.autoSync && this.state.meta.lastSyncedAt === null && this.state.meta.cursor === 0 && this.state.entities.size === 0;
    this.touchData();
  }

  private attach(): void {
    const channel = this.platform.openChannel(`brainlift-sync-${this.userId}`);
    this.channel = channel;
    channel?.onMessage((message) => this.onChannelMessage(message));
    this.detach.push(this.platform.onHidden(() => void this.drafts.flush().catch(() => {})));
    if (!this.autoSync) return;
    this.detach.push(
      this.platform.onOnline(() => {
        this.browserOnline = true;
        this.failures = 0;
        this.emit('status');
        this.requestSync();
      }),
      this.platform.onOffline(() => {
        this.browserOnline = false;
        this.emit('status');
      }),
      this.platform.onVisible(() => this.requestSync()),
    );
    const tick = () => {
      this.periodic = this.platform.setTimeout(() => {
        // Another tab may have just synced; the timestamp is shared through the database.
        const recent = this.state.meta.lastSyncedAt !== null && this.platform.now() - this.state.meta.lastSyncedAt < PERIODIC_MS * 0.8;
        // A retry that is already scheduled keeps its (backed-off) time.
        if (this.timer === null && (!recent || this.pendingCount() > 0 || this.lastAttemptFailed)) this.requestSync();
        tick();
      }, PERIODIC_MS);
    };
    tick();
    this.requestSync();
  }

  /**
   * Sign-out. Tries to deliver the outbox for at most `flushTimeoutMs`, then
   * forgets everything in memory and removes the cached copies that have
   * nothing unsent. Outbox, attention list, uploads and drafts stay on disk.
   */
  async stop(options?: { flushTimeoutMs?: number }): Promise<void> {
    if (this.closed || this.stopping) return;
    const flushTimeoutMs = options?.flushTimeoutMs ?? 3_000;
    this.detach.forEach((off) => off());
    this.detach = [];
    this.clearTimers();
    await this.drafts.flush().catch(() => {});
    if (flushTimeoutMs > 0 && this.pendingCount() > 0 && this.platform.isOnline()) {
      await Promise.race([
        this.syncNow().catch(() => 'error'),
        new Promise<void>((resolve) => this.platform.setTimeout(resolve, flushTimeoutMs)),
      ]);
    }
    // From here a sync that is still waiting for the network commits nothing;
    // whatever the server did with it is answered as a duplicate next time.
    this.stopping = true;
    this.clearTimers();
    try {
      await this.commit((draft) => {
        const keep = new Set<string>();
        for (const entry of draft.outbox) {
          if (entry.acked) draft.removeOutbox(entry.seq);
          else entry.targets.forEach((key) => keep.add(key));
        }
        for (const key of [...draft.entities.keys()]) if (!keep.has(key)) draft.deleteRecord(key);
        for (const id of [...draft.conflicts.keys()]) draft.deleteConflict(id);
        // The cache is gone, so the next sign-in must fetch everything again.
        draft.meta.cursor = 0;
        draft.meta.lastSyncedAt = null;
      }, true);
    } catch {
      /* the cache could not be cleared; the unsent work is still there, which is what matters */
    }
    this.closed = true;
    this.uploadQueue.stop();
    await this.drafts.close().catch(() => {});
    this.channel?.close();
    this.channel = null;
    this.storage.close();
    this.state = emptyState();
    this.stable.clear();
    this.touchData();
    this.emit('uploads');
    this.emit('drafts');
  }

  get isClosed(): boolean {
    return this.closed || this.stopping;
  }

  private clearTimers(): void {
    if (this.timer !== null) this.platform.clearTimeout(this.timer);
    if (this.periodic !== null) this.platform.clearTimeout(this.periodic);
    this.timer = null;
    this.periodic = null;
  }

  // ───────────────────────────── subscriptions ─────────────────────────────

  subscribe(topic: Topic, listener: () => void): () => void {
    this.listeners[topic].add(listener);
    return () => this.listeners[topic].delete(listener);
  }

  private emit(topic: Topic): void {
    if (topic === 'status' || topic === 'data') this.statusSnapshot = null;
    for (const listener of [...this.listeners[topic]]) listener();
  }

  private touchData(): void {
    this.dataVersion += 1;
    this.emit('data');
    this.emit('status');
  }

  private onChannelMessage(message: unknown): void {
    if (this.closed || !message || typeof message !== 'object') return;
    const { type, keys } = message as { type?: string; keys?: unknown };
    if (type === 'state') void this.refresh().catch(() => {});
    else if (type === 'drafts' && Array.isArray(keys)) void this.drafts.reload(keys.filter((key): key is string => typeof key === 'string')).catch(() => {});
    else if (type === 'uploads') void this.uploadQueue.reload().catch(() => {});
    else if (type === 'uploaded') this.onUploaded();
  }

  // ───────────────────────────── transactions ─────────────────────────────

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * Runs `change` against the current state inside one read-write
   * transaction. Resolves after the transaction has committed and the mirror
   * has been replaced; rejects without changing anything otherwise.
   */
  private commit<T>(change: (draft: Draft) => T, whileStopping = false): Promise<T> {
    return this.serialized(async () => {
      if (this.closed || (this.stopping && !whileStopping)) throw new SyncError('not_started', NOT_SIGNED_IN);
      const reloaded: { state: State | null } = { state: null };
      let draft: Draft | null = null;
      let value: T;
      try {
        value = await this.storage.write(CORE_STORES, async (tx) => {
          const rev = (await tx.get<number>('meta', 'rev')) ?? 0;
          let base = this.state;
          if (rev !== base.meta.rev) {
            base = await loadState(tx);
            reloaded.state = base;
          }
          const working = new Draft(base);
          const result = change(working);
          if (working.changed) {
            working.meta.rev = rev + 1;
            working.flush(tx);
            draft = working;
          }
          return result;
        });
      } catch (error) {
        // What was read is still true even though nothing was written.
        if (reloaded.state) {
          this.state = reloaded.state;
          this.touchData();
        }
        throw toStorageError(error);
      }
      const committed = draft as Draft | null;
      if (committed) {
        this.state = committed.toState();
        if (committed.changedData || reloaded.state) this.touchData();
        else this.emit('status');
        this.channel?.post({ type: 'state' });
      } else if (reloaded.state) {
        this.state = reloaded.state;
        this.touchData();
      }
      return value;
    });
  }

  /** Adopts what other tabs have written. */
  private refresh(): Promise<void> {
    return this.serialized(async () => {
      if (this.closed) return;
      const loaded = await this.storage.read(CORE_STORES, async (tx) => {
        const rev = (await tx.get<number>('meta', 'rev')) ?? 0;
        return rev === this.state.meta.rev ? null : loadState(tx);
      });
      if (loaded && !this.closed) {
        this.state = loaded;
        this.touchData();
      }
    });
  }

  private nowIso(): string {
    // Strictly increasing on this device, so two changes in the same millisecond keep their order.
    this.lastOpAt = Math.max(this.platform.now(), this.lastOpAt + 1);
    return new Date(this.lastOpAt).toISOString();
  }

  private enqueue(draft: Draft, op: Op, targets: string[], hint?: OutboxEntry['hint']): void {
    draft.meta.seq += 1;
    const entry: OutboxEntry = hint ? { seq: draft.meta.seq, op, targets, hint } : { seq: draft.meta.seq, op, targets };
    draft.addOutbox(entry);
    const locals = new Map<string, Copy | null>();
    for (const key of targets) locals.set(key, draft.entities.get(key)?.local ?? null);
    applyEntry(entry, locals);
    for (const [key, local] of locals) draft.setLocal(key, local);
  }

  private async mutate<T>(change: (draft: Draft) => T): Promise<T> {
    const value = await this.commit(change);
    this.requestSync(MUTATION_DEBOUNCE_MS);
    return value;
  }

  // ───────────────────────────── reads ─────────────────────────────

  private view<T>(key: string, compute: (context: ViewContext) => T): T {
    const now = this.platform.now();
    if (this.viewVersion !== this.dataVersion || now - this.viewTime > VIEW_MAX_AGE_MS) {
      this.viewVersion = this.dataVersion;
      this.viewTime = now;
      this.viewContext = null;
      this.fresh.clear();
    }
    if (this.fresh.has(key)) return this.stable.get(key) as T;
    if (!this.viewContext) this.viewContext = this.buildContext(now);
    let value = compute(this.viewContext);
    // Hand React the previous object when nothing in it changed.
    if (this.stable.has(key) && sameJson(this.stable.get(key), value)) value = this.stable.get(key) as T;
    this.stable.set(key, value);
    this.fresh.add(key);
    return value;
  }

  private buildContext(now: number): ViewContext {
    const pending = new Set<string>();
    const resolving = new Set<string>();
    for (const entry of this.state.outbox) {
      if (entry.op.kind === 'resolve') resolving.add(entry.op.conflictId);
      if (!entry.acked) entry.targets.forEach((key) => pending.add(key));
    }
    const conflictByKey = new Map<string, WireConflict>();
    for (const conflict of this.state.conflicts.values()) {
      // Resolved here, answer not back yet: already dealt with as far as the student is concerned.
      if (!resolving.has(conflict.id)) conflictByKey.set(entityKey(conflict.entity, conflict.entityId), conflict);
    }
    return { entities: this.state.entities, pending, conflictByKey, now };
  }

  private get loading(): boolean {
    return this.initialSyncPending;
  }

  liveDecks(): Live<Deck[]> {
    return this.view('live:decks', (context) => ({ data: allDecks(context), loading: this.loading }));
  }

  liveDeck(id: string): Live<Deck | null> {
    return this.view(`live:deck:${id}`, (context) => ({ data: allDecks(context).find((deck) => deck.id === id) ?? null, loading: this.loading }));
  }

  liveCards(deckId: string): Live<Card[]> {
    return this.view(`live:cards:${deckId}`, (context) => ({ data: cardsOfDeck(deckId, context), loading: this.loading }));
  }

  liveQuizzes(): Live<Quiz[]> {
    return this.view('live:quizzes', (context) => ({ data: allQuizzes(context), loading: this.loading }));
  }

  liveQuiz(id: string): Live<Quiz | null> {
    return this.view(`live:quiz:${id}`, (context) => {
      const record = liveRecord(context.entities, entityKey('quiz', id));
      return { data: record ? toQuiz(record, context) : null, loading: this.loading };
    });
  }

  openConflicts(scope: ConflictSection | { deckId: string }): SyncConflict[] {
    const key = typeof scope === 'string' ? `conflicts:${scope}` : `conflicts:deck:${scope.deckId}`;
    return this.view(key, (context) => {
      const found: SyncConflict[] = [];
      for (const conflict of context.conflictByKey.values()) {
        const mapped = toSyncConflict(conflict, this.deviceId);
        const inScope =
          typeof scope === 'string'
            ? mapped.section === scope
            : (mapped.entity === 'deck' && mapped.entityId === scope.deckId) || (mapped.entity === 'card' && mapped.deckId === scope.deckId);
        if (inScope) found.push(mapped);
      }
      return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    });
  }

  attentionItems(): AttentionItem[] {
    return this.view('attention', () =>
      this.state.attention.map((entry) => ({
        id: entry.opId,
        kind: entry.op.kind,
        entity: 'entity' in entry.op ? entry.op.entity : entry.op.kind === 'review' ? 'card' : null,
        entityId: 'id' in entry.op ? entry.op.id : null,
        message: entry.error.message,
        at: entry.at,
      })),
    );
  }

  /** Removes a refused change from the attention list once the student has seen it. */
  async dismissAttention(opId: string): Promise<void> {
    await this.commit((draft) => draft.deleteAttention(opId));
  }

  private pendingCount(): number {
    return this.state.outbox.reduce((count, entry) => (entry.acked ? count : count + 1), 0);
  }

  isOnline(): boolean {
    return this.browserOnline && !this.lastAttemptFailed;
  }

  status(): SyncStatus {
    if (this.statusSnapshot) return this.statusSnapshot;
    const pendingChanges = this.pendingCount();
    const pendingUploads = this.uploadQueue.pendingCount();
    const online = this.isOnline();
    const next: SyncStatus = {
      state: this.paused ? 'paused' : !online ? 'offline' : pendingChanges > 0 || pendingUploads > 0 ? 'saving' : 'saved',
      online,
      pendingChanges,
      pendingUploads,
      needsAttention: this.state.attention.length,
      lastSyncedAt: this.state.meta.lastSyncedAt,
    };
    const previous = this.stable.get('status') as SyncStatus | undefined;
    this.statusSnapshot = previous && sameJson(previous, next) ? previous : next;
    this.stable.set('status', this.statusSnapshot);
    return this.statusSnapshot;
  }

  uploadList(): QueuedUpload[] {
    return this.uploadQueue.list();
  }

  // ───────────────────────────── decks ─────────────────────────────

  readonly decks = {
    create: async (input: NewDeckInput): Promise<Deck> => {
      const name = requireText(input?.name, 'Give the deck a name');
      const id = this.platform.uuid();
      await this.mutate((draft) => {
        const at = this.nowIso();
        const data: Data = {
          name,
          category: input.category ?? null,
          tags: input.tags ?? [],
          language: null,
          fileId: null,
          fileName: null,
          createdAt: at,
        };
        this.enqueue(draft, { opId: this.platform.uuid(), kind: 'put', entity: 'deck', id, patch: data, at }, [entityKey('deck', id)]);
        (input.cards ?? []).forEach((card, index) => {
          const cardId = this.platform.uuid();
          const cardAt = this.nowIso();
          const cardData: Data = {
            deckId: id,
            question: text(card.question),
            answer: text(card.answer),
            citation: card.citation ?? null,
            position: index + 1,
            createdAt: cardAt,
            ...newCardSchedule(this.platform.now()),
          };
          this.enqueue(draft, { opId: this.platform.uuid(), kind: 'put', entity: 'card', id: cardId, patch: cardData, at: cardAt }, [
            entityKey('card', cardId),
          ]);
        });
      });
      return this.liveDeck(id).data as Deck;
    },

    update: (id: string, patch: DeckPatch): Promise<void> => this.patchEntity('deck', id, patch as Data, ['name', 'category', 'tags'], 'That deck no longer exists'),

    remove: (id: string): Promise<void> =>
      this.mutate((draft) => {
        const key = entityKey('deck', id);
        const record = liveRecord(draft.entities, key);
        if (!record) return;
        const cards: Record<string, { question: unknown; answer: unknown }> = {};
        const targets = [key];
        for (const candidate of draft.entities.values()) {
          if (candidate.entity !== 'card' || !candidate.local || candidate.local.deleted || candidate.local.data.deckId !== id) continue;
          cards[candidate.id] = { question: candidate.local.data.question ?? '', answer: candidate.local.data.answer ?? '' };
          targets.push(candidate.key);
        }
        const base: Data = { ...pick(record.local.data, CONTENT_FIELDS.deck), cards };
        this.enqueue(draft, { opId: this.platform.uuid(), kind: 'delete', entity: 'deck', id, base, at: this.nowIso() }, targets);
      }),

    get: async (id: string): Promise<Deck | null> => this.liveDeck(id).data,
  };

  // ───────────────────────────── cards ─────────────────────────────

  readonly cards = {
    create: async (deckId: string, input: NewCardInput, options?: { id?: string; afterCardId?: string | null }): Promise<Card> => {
      const id = options?.id ?? this.platform.uuid();
      if (!UUID.test(id)) throw new SyncError('invalid', 'A card id must be a UUID');
      const key = entityKey('card', id);
      await this.mutate((draft) => {
        const existing = draft.entities.get(key);
        if (existing?.local && !existing.local.deleted) throw new SyncError('invalid', 'That card already exists');
        // Undo of a delete: the card comes back exactly as it was, schedule included.
        const previous = existing?.local?.deleted ? existing.local.data : null;
        const ownerDeckId = typeof previous?.deckId === 'string' ? previous.deckId : deckId;
        if (!liveRecord(draft.entities, entityKey('deck', ownerDeckId))) throw new SyncError('not_found', 'That deck no longer exists');

        const siblings = this.siblingsOf(draft, ownerDeckId);
        let index = siblings.length;
        if (options?.afterCardId === null) index = 0;
        else if (options?.afterCardId !== undefined) {
          const found = siblings.findIndex((card) => card.id === options.afterCardId);
          if (found >= 0) index = found + 1;
        }
        let position = between(siblings[index - 1]?.position, siblings[index]?.position);
        if (position === null) {
          // No room left between the neighbours: renumber the deck around the new card.
          siblings.forEach((card, at) => {
            const wanted = at < index ? at + 1 : at + 2;
            if (card.position !== wanted) this.enqueuePosition(draft, card.id, card.position, wanted);
          });
          position = index + 1;
        }
        const at = this.nowIso();
        const createdAt = typeof previous?.createdAt === 'string' ? previous.createdAt : at;
        const wanted: Data = { question: text(input.question), answer: text(input.answer), citation: input.citation ?? null };
        // The server brings a card back from the trash only as it was deleted;
        // a put with other content there is a create collision (spec §5.2).
        // So the put restores the deleted content, and what differs now
        // follows as an ordinary edit of it.
        const content: Data = previous
          ? { question: text(previous.question), answer: text(previous.answer), citation: typeof previous.citation === 'string' ? previous.citation : null }
          : wanted;
        const data: Data = {
          deckId: ownerDeckId,
          ...content,
          position,
          createdAt,
          ...(previous ? pick(previous, SCHEDULE_FIELDS) : newCardSchedule(this.platform.now())),
        };
        this.enqueue(draft, { opId: this.platform.uuid(), kind: 'put', entity: 'card', id, patch: data, at }, [key]);
        const changes: Data = {};
        const base: Data = {};
        for (const field of Object.keys(wanted)) {
          if (sameJson(content[field], wanted[field])) continue;
          changes[field] = wanted[field];
          base[field] = content[field];
        }
        if (Object.keys(changes).length > 0) {
          this.enqueue(draft, { opId: this.platform.uuid(), kind: 'patch', entity: 'card', id, patch: changes, base, at: this.nowIso() }, [key]);
        }
      });
      return this.cardView(id) as Card;
    },

    update: (id: string, patch: CardPatch): Promise<void> =>
      this.patchEntity('card', id, patch as Data, ['question', 'answer', 'citation'], 'That card no longer exists'),

    remove: (id: string): Promise<void> => this.removeEntity('card', id),

    setOrder: (deckId: string, orderedCardIds: string[]): Promise<void> =>
      this.mutate((draft) => {
        const siblings = this.siblingsOf(draft, deckId);
        const byId = new Map(siblings.map((card) => [card.id, card]));
        const seen = new Set<string>();
        const order: Array<{ id: string; position: number }> = [];
        for (const id of orderedCardIds) {
          const card = byId.get(id);
          if (!card || seen.has(id)) continue;
          seen.add(id);
          order.push(card);
        }
        // Cards the caller did not know about (added on another device a moment ago) keep their order, at the end.
        for (const card of siblings) if (!seen.has(card.id)) order.push(card);
        order.forEach((card, index) => {
          if (card.position !== index + 1) this.enqueuePosition(draft, card.id, card.position, index + 1);
        });
      }),

    review: async (cardId: string, quality: ReviewQuality): Promise<Card> => {
      const key = entityKey('card', cardId);
      await this.mutate((draft) => {
        const record = liveRecord(draft.entities, key);
        if (!record) throw new SyncError('not_found', 'That card no longer exists');
        const data = record.local.data;
        const number = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
        const schedule = calculateSpacedRepetition(
          number(data.easeFactor, 2.5),
          number(data.interval, 0),
          number(data.repetitions, 0),
          ratingOf(quality),
        );
        // A review is always later than the state the student was looking at,
        // even when another device's clock (or this one's) is wrong.
        const seen = typeof data.lastReviewed === 'string' ? Date.parse(data.lastReviewed) : Number.NaN;
        const clock = Date.parse(this.nowIso());
        const at = new Date(Number.isFinite(seen) && seen >= clock ? seen + 1 : clock).toISOString();
        this.enqueue(
          draft,
          {
            opId: this.platform.uuid(),
            kind: 'review',
            id: cardId,
            quality,
            at,
            schedule: {
              easeFactor: schedule.easeFactor,
              interval: schedule.interval,
              repetitions: schedule.repetitions,
              nextDue: schedule.nextDue,
            },
          },
          // The deck's "last reviewed" moves with it.
          typeof data.deckId === 'string' ? [key, entityKey('deck', data.deckId)] : [key],
        );
      });
      return this.cardView(cardId) as Card;
    },

    list: async (deckId: string): Promise<Card[]> => this.liveCards(deckId).data,
  };

  private cardView(id: string): Card | null {
    return this.view(`card:${id}`, (context) => {
      const record = liveRecord(context.entities, entityKey('card', id));
      return record ? toCard(record, context) : null;
    });
  }

  private siblingsOf(draft: Draft, deckId: string): Array<{ id: string; position: number }> {
    const siblings: Array<{ id: string; position: number; createdAt: string }> = [];
    for (const record of draft.entities.values()) {
      if (record.entity !== 'card' || !record.local || record.local.deleted || record.local.data.deckId !== deckId) continue;
      const position = record.local.data.position;
      siblings.push({
        id: record.id,
        position: typeof position === 'number' && Number.isFinite(position) ? position : 0,
        createdAt: text(record.local.data.createdAt),
      });
    }
    return siblings.sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  private enqueuePosition(draft: Draft, cardId: string, from: number, to: number): void {
    this.enqueue(
      draft,
      { opId: this.platform.uuid(), kind: 'patch', entity: 'card', id: cardId, patch: { position: to }, base: { position: from }, at: this.nowIso() },
      [entityKey('card', cardId)],
    );
  }

  // ───────────────────────────── quizzes / sessions ─────────────────────────────

  private withQuestionIds(questions: NewQuizInput['questions']): QuizQuestion[] {
    return (questions ?? []).map((question) => {
      const normalized: QuizQuestion = {
        id: typeof question.id === 'string' && question.id !== '' ? question.id : this.platform.uuid(),
        question: text(question.question),
        options: Array.isArray(question.options) ? question.options.map(text) : [],
        correctAnswer: Math.max(0, Math.round(clamp(question.correctAnswer, 0, Number.MAX_SAFE_INTEGER))),
      };
      if (typeof question.explanation === 'string') normalized.explanation = question.explanation;
      return normalized;
    });
  }

  readonly quizzes = {
    create: async (input: NewQuizInput): Promise<Quiz> => {
      const title = requireText(input?.title, 'Give the quiz a title');
      const id = this.platform.uuid();
      await this.mutate((draft) => {
        const at = this.nowIso();
        const data: Data = {
          title,
          description: input.description ?? null,
          questions: this.withQuestionIds(input.questions),
          tags: input.tags ?? [],
          category: input.category ?? null,
          difficulty: input.difficulty ?? null,
          sourceType: 'manual',
          createdAt: at,
        };
        this.enqueue(draft, { opId: this.platform.uuid(), kind: 'put', entity: 'quiz', id, patch: data, at }, [entityKey('quiz', id)]);
      });
      return this.liveQuiz(id).data as Quiz;
    },

    update: (id: string, patch: QuizPatch): Promise<void> => {
      const prepared: Data = { ...patch };
      if (patch.questions !== undefined) prepared.questions = this.withQuestionIds(patch.questions);
      return this.patchEntity('quiz', id, prepared, ['title', 'description', 'questions', 'tags', 'category', 'difficulty'], 'That quiz no longer exists');
    },

    remove: (id: string): Promise<void> => this.removeEntity('quiz', id),

    get: async (id: string): Promise<Quiz | null> => this.liveQuiz(id).data,

    recordAttempt: (input: QuizAttemptInput): Promise<void> => {
      const totalQuestions = Math.round(clamp(input?.totalQuestions, 0, 500));
      if (totalQuestions < 1) return Promise.reject(new SyncError('invalid', 'An attempt needs at least one question'));
      const [startTime, endTime] = this.period(input.startTime, input.endTime);
      const eventId = this.eventId(input.id);
      return this.mutate((draft) => {
        if (this.eventQueued(draft, 'quiz_attempt', eventId)) return;
        this.enqueue(
          draft,
          {
            opId: this.platform.uuid(),
            kind: 'quiz_attempt',
            id: eventId,
            quizId: input.quizId,
            score: clamp(input.score, 0, 100),
            totalQuestions,
            answers: Array.isArray(input.answers) ? input.answers : [],
            timeSpent: clamp(input.timeSpent, 0, Number.MAX_SAFE_INTEGER),
            startTime,
            endTime,
            at: this.nowIso(),
          },
          [entityKey('quiz', input.quizId)],
        );
      });
    },
  };

  readonly sessions = {
    completeFlashcards: (input: FlashcardSessionInput): Promise<void> => {
      const cardIds = Array.isArray(input?.cardIds) ? input.cardIds.filter((id) => typeof id === 'string') : [];
      // A session in which no card was reviewed has nothing to record.
      if (cardIds.length === 0) return Promise.resolve();
      const [startTime, endTime] = this.period(input.startTime, input.endTime);
      const eventId = this.eventId(input.id);
      return this.mutate((draft) => {
        if (this.eventQueued(draft, 'flashcard_session', eventId)) return;
        this.enqueue(
          draft,
          {
            opId: this.platform.uuid(),
            kind: 'flashcard_session',
            id: eventId,
            deckId: input.deckId,
            cardIds,
            correctAnswers: Math.round(clamp(input.correctAnswers, 0, cardIds.length)),
            startTime,
            endTime,
            at: this.nowIso(),
          },
          [entityKey('deck', input.deckId)],
        );
      });
    },
  };

  /** The caller's id for an event when it is a UUID, otherwise a new one. */
  private eventId(given: unknown): string {
    return typeof given === 'string' && UUID_PATTERN.test(given) ? given.toLowerCase() : this.platform.uuid();
  }

  /**
   * True when this event is already waiting to be sent. The server ignores a
   * second event with the same id, so this only has to cover the time before
   * the first one is acknowledged.
   */
  private eventQueued(draft: Draft, kind: 'quiz_attempt' | 'flashcard_session', id: string): boolean {
    return draft.outbox.some((entry) => entry.op.kind === kind && entry.op.id === id);
  }

  /** A start and end the server accepts: both real times, the end not before the start. */
  private period(start: unknown, end: unknown): [string, string] {
    const now = this.platform.now();
    const parse = (value: unknown): number => {
      const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : now;
    };
    const endMs = parse(end);
    const startMs = Math.min(parse(start), endMs);
    return [new Date(startMs).toISOString(), new Date(endMs).toISOString()];
  }

  private patchEntity(entity: EntityKind, id: string, patch: Data, allowed: readonly string[], goneMessage: string): Promise<void> {
    return this.mutate((draft) => {
      const key = entityKey(entity, id);
      const record = liveRecord(draft.entities, key);
      if (!record) throw new SyncError('not_found', goneMessage);
      const changes: Data = {};
      const base: Data = {};
      for (const field of allowed) {
        if (!(field in patch) || patch[field] === undefined) continue;
        const before = record.local.data[field] === undefined ? null : record.local.data[field];
        const next = entity === 'quiz' && field === 'questions' ? keepUntouchedQuestions(before, patch[field] as QuizQuestion[]) : patch[field];
        if (sameJson(before, next)) continue;
        changes[field] = next;
        base[field] = before;
      }
      if (Object.keys(changes).length === 0) return;
      this.enqueue(draft, { opId: this.platform.uuid(), kind: 'patch', entity, id, patch: changes, base, at: this.nowIso() }, [key]);
    });
  }

  private removeEntity(entity: EntityKind, id: string): Promise<void> {
    return this.mutate((draft) => {
      const key = entityKey(entity, id);
      const record = liveRecord(draft.entities, key);
      // Already gone (deleted here or on another device): nothing left to do.
      if (!record) return;
      const base = pick(record.local.data, CONTENT_FIELDS[entity]);
      this.enqueue(draft, { opId: this.platform.uuid(), kind: 'delete', entity, id, base, at: this.nowIso() }, [key]);
    });
  }

  // ───────────────────────────── conflicts ─────────────────────────────

  readonly conflicts = {
    resolve: (conflictId: string, choice: ConflictChoice): Promise<void> =>
      this.mutate((draft) => {
        const conflict = draft.conflicts.get(conflictId);
        // Resolved on another device in the meantime, or resolved here already.
        if (!conflict || draft.outbox.some((entry) => entry.op.kind === 'resolve' && entry.op.conflictId === conflictId)) return;
        const keep = choice?.keep;
        if (typeof keep !== 'string' || keep === '') throw new SyncError('invalid', 'Choose which copy to keep');
        const key = entityKey(conflict.entity, conflict.entityId);
        const targets = [key];
        let hint: OutboxEntry['hint'];
        if (keep !== 'all' && keep !== 'current') {
          const candidate = conflict.candidates.find((copy) => copy.id === keep);
          if (!candidate) throw new SyncError('not_found', 'That copy is no longer available');
          hint = { key, deleted: !!candidate.deleted, data: candidate.data ?? {} };
          // Choosing "deleted" for a deck removes its cards with it.
          if (hint.deleted && conflict.entity === 'deck') {
            for (const record of draft.entities.values()) {
              if (record.entity === 'card' && record.local && !record.local.deleted && record.local.data.deckId === conflict.entityId) targets.push(record.key);
            }
          }
        }
        this.enqueue(draft, { opId: this.platform.uuid(), kind: 'resolve', conflictId, choice: keep, at: this.nowIso() }, targets, hint);
      }),

    history: async (query: HistoryQuery): Promise<HistoryEntry[]> => {
      const { entries } = await this.online(() => this.transport.history(this.userId, query));
      return (entries ?? []).map((entry) => ({
        id: entry.id,
        entity: entry.entity,
        entityId: entry.entityId,
        reason: entry.reason,
        label: entry.deviceLabel || 'Another device',
        at: entry.at,
        data: entry.data ?? {},
      }));
    },

    restore: async (historyId: string): Promise<void> => {
      const { records } = await this.online(() => this.transport.restore(this.userId, historyId));
      await this.commit((draft) => {
        const dirty = new Set<string>();
        this.applyRecords(draft, records ?? [], dirty);
        for (const record of rebuildLocals(draft.entities, draft.outbox, dirty)) draft.putRecord(record);
      });
      this.requestSync();
    },
  };

  /** Runs an online-only request and words its failure for the screen. */
  private async online<T>(request: () => Promise<T>): Promise<T> {
    if (this.closed || this.stopping) throw new SyncError('not_started', NOT_SIGNED_IN);
    try {
      return await request();
    } catch (error) {
      if (error instanceof TransportError && error.kind === 'refused') throw new SyncError('invalid', error.message);
      if (error instanceof TransportError && error.kind === 'auth') throw new SyncError('not_started', 'Your session has ended. Sign in again.');
      throw new SyncError('offline', 'This needs a connection. Try again when you are back online.');
    }
  }

  // ───────────────────────────── sync loop ─────────────────────────────

  /** Ask for a sync soon. Never throws. */
  requestSync(delayMs = 0): void {
    if (!this.autoSync || this.closed || this.stopping) return;
    const due = this.platform.now() + delayMs;
    if (this.timer !== null) {
      if (this.timerDue <= due) return;
      this.platform.clearTimeout(this.timer);
    }
    this.timerDue = due;
    this.timer = this.platform.setTimeout(() => {
      this.timer = null;
      void this.syncNow();
    }, delayMs);
  }

  /**
   * Runs one full push + pull and reports how it went. If a sync is already
   * running this waits for it and then runs another, so the result always
   * covers everything queued before the call. Never throws.
   */
  async syncNow(): Promise<SyncOutcome> {
    while (this.cycle) {
      // A request that never comes back must not keep a signed-out engine's callers waiting.
      if (this.closed || this.stopping) return 'stopped';
      await this.cycle;
    }
    if (this.closed || this.stopping) return 'stopped';
    const cycle = this.runCycle().finally(() => {
      if (this.cycle === cycle) this.cycle = null;
    });
    this.cycle = cycle;
    return cycle;
  }

  private async runCycle(): Promise<SyncOutcome> {
    this.browserOnline = this.platform.isOnline();
    if (!this.browserOnline) {
      // Not worth a request; the `online` event starts the next attempt.
      this.finishAttempt();
      return 'offline';
    }
    try {
      const result = await this.withSyncLock(() => this.pushAndPull());
      if (result === 'busy') {
        this.requestSync(2_000);
        return 'busy';
      }
      this.lastAttemptFailed = false;
      this.paused = false;
      this.failures = 0;
      this.finishAttempt();
      this.uploadQueue.kick();
      // Changes made while this sync was running go out right away, unless
      // the server is not answering for them (then the timer retries).
      if (!result.stalled && this.pendingCount() > 0) this.requestSync(MUTATION_DEBOUNCE_MS);
      return 'ok';
    } catch (error) {
      if (this.closed || this.stopping) return 'stopped';
      if (error instanceof TransportError && error.kind === 'auth') {
        this.paused = true;
        this.finishAttempt();
        return 'paused';
      }
      this.failures += 1;
      const offline = error instanceof TransportError && error.kind === 'network';
      if (offline) this.lastAttemptFailed = true;
      this.finishAttempt();
      this.requestSync(this.backoff());
      return offline ? 'offline' : 'error';
    }
  }

  private finishAttempt(): void {
    if (this.initialSyncPending) {
      this.initialSyncPending = false;
      this.touchData();
    } else {
      this.emit('status');
    }
  }

  private backoff(): number {
    const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, this.failures - 1));
    // Jitter keeps a classroom of devices from retrying in step.
    return Math.round(ceiling * (0.5 + this.platform.random() * 0.5));
  }

  private uploadStalled(kind: 'network' | 'auth' | 'busy'): void {
    if (this.closed || this.stopping) return;
    if (kind === 'auth') {
      this.paused = true;
      this.emit('status');
      return;
    }
    // 'busy' is paced by the upload queue itself.
    if (kind !== 'network') return;
    this.failures += 1;
    this.lastAttemptFailed = true;
    this.emit('status');
    // The next successful sync proves the connection is back and restarts the uploads.
    this.requestSync(this.backoff());
  }

  private assertRunning(): void {
    if (this.closed || this.stopping) throw new SyncError('not_started', NOT_SIGNED_IN);
  }

  private async pushAndPull(): Promise<{ stalled: boolean }> {
    await this.refresh();
    let stalled = false;

    for (;;) {
      this.assertRunning();
      const batch = this.state.outbox.filter((entry) => !entry.acked).slice(0, PUSH_BATCH);
      if (batch.length === 0) break;
      await this.renewLease();
      const response = await this.transport.push(this.userId, {
        deviceId: this.deviceId,
        deviceLabel: this.deviceLabel,
        ops: batch.map((entry) => entry.op),
      });
      this.assertRunning();
      const results = Array.isArray(response?.results) ? response.results : [];
      const progressed = await this.commit((draft) => this.applyResults(draft, batch, results));
      if (!progressed) {
        stalled = true;
        break;
      }
    }

    for (;;) {
      this.assertRunning();
      // Only confirmations that arrived before this request can be covered by its answer.
      const ackedBefore = new Set(this.state.outbox.filter((entry) => entry.acked).map((entry) => entry.seq));
      const cursor = this.state.meta.cursor;
      await this.renewLease();
      const page = await this.transport.pull(this.userId, cursor, PULL_LIMIT);
      this.assertRunning();
      await this.commit((draft) => this.applyPull(draft, page, ackedBefore));
      if (!page.hasMore) break;
      if (!(page.cursor > cursor)) break;
    }
    return { stalled };
  }

  /** Stores newer server copies. Returns the keys the given changes cover. */
  private applyRecords(draft: Draft, changes: Change[], dirty: Set<string>): Set<string> {
    const covered = new Set<string>();
    for (const change of changes) {
      if (!change || typeof change.id !== 'string' || typeof change.entity !== 'string') continue;
      const key = entityKey(change.entity, change.id);
      covered.add(key);
      const existing = draft.entities.get(key);
      if (existing?.server && existing.server.version > change.version) continue;
      // A deletion may arrive without the content; keep the last known one so undo can restore it.
      const data = change.deleted && emptyData(change.data) ? existing?.server?.data ?? existing?.local?.data ?? {} : change.data ?? {};
      draft.putRecord({
        key,
        entity: change.entity,
        id: change.id,
        server: { version: change.version, deleted: !!change.deleted, data },
        local: existing?.local ?? null,
      });
      dirty.add(key);
    }
    return covered;
  }

  private rebuild(draft: Draft, dirty: Set<string>): void {
    for (const record of rebuildLocals(draft.entities, draft.outbox, dirty)) draft.putRecord(record);
  }

  /** Spec §4.2, one result at a time. Returns whether any op left the "unsent" state. */
  private applyResults(draft: Draft, batch: OutboxEntry[], results: Result[]): boolean {
    const answers = new Map(results.filter((result) => result && typeof result.opId === 'string').map((result) => [result.opId, result]));
    const queued = new Map(draft.outbox.map((entry) => [entry.seq, entry]));
    const dirty = new Set<string>();
    let progressed = false;

    for (const sent of batch) {
      const entry = queued.get(sent.seq);
      const result = answers.get(sent.op.opId);
      // No answer for this op: it stays exactly where it is and goes out again.
      if (!entry || entry.acked || !result) continue;

      let status = result.status;
      if (status === 'duplicate') {
        // A repeat names the original outcome; an op that was refused or set
        // aside the first time must not be mistaken for an applied one.
        if (result.originalStatus === 'rejected' || (!result.originalStatus && result.error)) status = 'rejected';
        else if (result.originalStatus === 'conflict') status = 'conflict';
      }

      const records = [...(result.record ? [result.record] : []), ...(Array.isArray(result.records) ? result.records : [])];
      // An applied op can still open or change a conflict (a card edit that brings back a deleted deck, …).
      if (result.conflict && typeof result.conflict.id === 'string') draft.putConflict(result.conflict);

      switch (status) {
        case 'applied':
        case 'merged':
        case 'noop':
        case 'duplicate': {
          const covered = this.applyRecords(draft, records, dirty);
          if (entry.targets.every((key) => covered.has(key))) {
            draft.removeOutbox(entry.seq);
            entry.targets.forEach((key) => dirty.add(key));
          } else {
            // Keep showing its effect until the pull that contains it.
            draft.replaceOutbox({ ...entry, acked: true });
          }
          progressed = true;
          break;
        }
        case 'conflict': {
          this.applyRecords(draft, records, dirty);
          draft.removeOutbox(entry.seq);
          entry.targets.forEach((key) => dirty.add(key));
          progressed = true;
          break;
        }
        case 'rejected': {
          draft.removeOutbox(entry.seq);
          draft.putAttention({
            opId: entry.op.opId,
            op: entry.op,
            targets: entry.targets,
            error: {
              code: result.error?.code || 'rejected',
              message: result.error?.message || 'The server could not accept this change',
            },
            at: this.platform.now(),
          });
          entry.targets.forEach((key) => dirty.add(key));
          progressed = true;
          break;
        }
        default:
          // A status this build does not know: keep the op.
          break;
      }
    }
    this.rebuild(draft, dirty);
    return progressed;
  }

  private applyPull(draft: Draft, page: PullResponse, ackedBefore: Set<number>): void {
    const dirty = new Set<string>();
    const inPage = this.applyRecords(draft, Array.isArray(page.changes) ? page.changes : [], dirty);

    // The server sends every open conflict each time, so its list replaces ours.
    if (Array.isArray(page.conflicts)) {
      const incoming = new Map(page.conflicts.filter((conflict) => conflict && typeof conflict.id === 'string').map((conflict) => [conflict.id, conflict]));
      for (const id of [...draft.conflicts.keys()]) if (!incoming.has(id)) draft.deleteConflict(id);
      for (const conflict of incoming.values()) if (!sameJson(draft.conflicts.get(conflict.id), conflict)) draft.putConflict(conflict);
    }

    for (const entry of draft.outbox.slice()) {
      if (!entry.acked || !ackedBefore.has(entry.seq)) continue;
      // Its effect is now in the server copy we hold (or, on the last page, in everything we hold).
      if (!page.hasMore || entry.targets.every((key) => inPage.has(key))) {
        draft.removeOutbox(entry.seq);
        entry.targets.forEach((key) => dirty.add(key));
      }
    }

    this.rebuild(draft, dirty);
    // The cursor moves in the same transaction as the changes it accounts for.
    if (typeof page.cursor === 'number' && page.cursor > draft.meta.cursor) draft.meta.cursor = page.cursor;
    if (!page.hasMore) draft.meta.lastSyncedAt = this.platform.now();
  }

  // ───────────────────────────── one sync at a time ─────────────────────────────

  private leaseHeld = false;

  private async withSyncLock<T>(fn: () => Promise<T>): Promise<T | 'busy'> {
    if (this.platform.lock) return this.platform.lock(`brainlift-sync-${this.userId}`, fn);
    // No Web Locks in this browser: a lease in the database, renewed before
    // every request and expiring on its own if the tab dies.
    const acquired = await this.storage.write(['meta'], async (tx) => {
      const lease = await tx.get<{ holder: string; expires: number }>('meta', 'lease');
      if (lease && lease.holder !== this.instanceId && lease.expires > this.platform.now()) return false;
      tx.put('meta', { holder: this.instanceId, expires: this.platform.now() + LEASE_MS }, 'lease');
      return true;
    });
    if (!acquired) return 'busy';
    this.leaseHeld = true;
    try {
      return await fn();
    } finally {
      this.leaseHeld = false;
      await this.storage
        .write(['meta'], async (tx) => {
          const lease = await tx.get<{ holder: string }>('meta', 'lease');
          if (lease?.holder === this.instanceId) tx.delete('meta', 'lease');
        })
        .catch(() => {});
    }
  }

  private async renewLease(): Promise<void> {
    if (!this.leaseHeld) return;
    const mine = await this.storage.write(['meta'], async (tx) => {
      const lease = await tx.get<{ holder: string }>('meta', 'lease');
      if (lease && lease.holder !== this.instanceId) return false;
      tx.put('meta', { holder: this.instanceId, expires: this.platform.now() + LEASE_MS }, 'lease');
      return true;
    });
    // Another tab took over after ours expired; let it finish the job.
    if (!mine) throw new TransportError('busy', 'Another tab is syncing');
  }
}
