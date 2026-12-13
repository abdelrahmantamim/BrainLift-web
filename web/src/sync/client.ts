/**
 * The app-wide `sync` object: owns the engine of whoever is signed in, swaps
 * it on sign-out / sign-in, and gives hooks stable snapshots to read whether
 * or not an engine is running.
 */
import type {
  Card,
  ConflictSection,
  Deck,
  Live,
  QueuedUpload,
  Quiz,
  SyncApi,
  SyncConflict,
  SyncStatus,
} from './contract';
import { Engine, type AttentionItem, type Topic } from './engine';
import { createHttpTransport } from './httpTransport';
import { createBrowserPlatform, describeDevice, getDeviceId } from './platform';
import { openIdbStorage, userDatabaseName } from './storage';
import { SyncError, type DraftRecord, type SyncPlatform, type SyncTransport } from './types';

export interface ResumeItem {
  kind: 'quiz' | 'flashcards';
  id: string;
  title: string;
  detail: string;
  href: string;
  updatedAt: number;
}

/** Overrides for tests; the app uses the defaults. */
export interface SyncClientConfig {
  transport?: SyncTransport;
  platform?: SyncPlatform;
  idbFactory?: IDBFactory;
  deviceId?: string;
  deviceLabel?: string;
  autoSync?: boolean;
}

const TOPICS: Topic[] = ['data', 'status', 'uploads', 'drafts'];
const RESUME_PREFIX = 'resume:';

const LOADING_DECKS: Live<Deck[]> = { data: [], loading: true };
const LOADING_DECK: Live<Deck | null> = { data: null, loading: true };
const LOADING_CARDS: Live<Card[]> = { data: [], loading: true };
const LOADING_QUIZZES: Live<Quiz[]> = { data: [], loading: true };
const LOADING_QUIZ: Live<Quiz | null> = { data: null, loading: true };
const NO_CONFLICTS: SyncConflict[] = [];
const NO_UPLOADS: QueuedUpload[] = [];
const NO_RESUME: ResumeItem[] = [];
const NO_ATTENTION: AttentionItem[] = [];

/** `useDraft` snapshot when no database is open yet. */
export const DRAFT_NOT_READY = Symbol('draft-not-ready');
/** `useDraft` snapshot when the database is open and holds nothing under the key. */
export const DRAFT_ABSENT = Symbol('draft-absent');
export type DraftSnapshot = DraftRecord | typeof DRAFT_NOT_READY | typeof DRAFT_ABSENT;

function isResumeItem(value: unknown): value is ResumeItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ResumeItem>;
  return (item.kind === 'quiz' || item.kind === 'flashcards') && typeof item.id === 'string' && typeof item.href === 'string';
}

export class SyncClient implements SyncApi {
  private engine: Engine | null = null;
  /** The user the app last asked for; null after `stop()`. */
  private wanted: string | null = null;
  private startPromise: Promise<void> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private config: SyncClientConfig = {};
  private unbridge: Array<() => void> = [];
  private readonly listeners: Record<Topic, Set<() => void>> = { data: new Set(), status: new Set(), uploads: new Set(), drafts: new Set() };
  private readonly uploadListeners = new Set<() => void>();
  private idleStatus: SyncStatus | null = null;
  private resumeCache: { engine: Engine; version: number; items: ResumeItem[] } | null = null;

  configure(config: SyncClientConfig): void {
    this.config = config;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  start = (userId: string): Promise<void> => {
    if (typeof userId !== 'string' || userId === '') return Promise.reject(new SyncError('invalid', 'A user id is required to start sync'));
    if (this.wanted === userId && this.startPromise) return this.startPromise;
    this.wanted = userId;
    const started = this.chain.then(async () => {
      if (this.engine) {
        if (this.engine.userId === userId && !this.engine.isClosed) return;
        // A different student: the previous one's engine must be gone before anything of the new one's is opened.
        await this.shutdown({ flushTimeoutMs: 0 });
      }
      if (this.wanted !== userId) return;
      const platform = this.config.platform ?? createBrowserPlatform();
      const storage = await openIdbStorage(userDatabaseName(userId), this.config.idbFactory);
      const engine = await Engine.open({
        userId,
        storage,
        platform,
        transport: this.config.transport ?? createHttpTransport(),
        deviceId: this.config.deviceId ?? getDeviceId(),
        deviceLabel: this.config.deviceLabel ?? describeDevice(typeof navigator !== 'undefined' ? navigator.userAgent : ''),
        autoSync: this.config.autoSync,
        onUploaded: () => this.uploadListeners.forEach((listener) => listener()),
      });
      if (this.wanted !== userId) {
        // Signed out (or switched) while the database was opening.
        await engine.stop({ flushTimeoutMs: 0 });
        return;
      }
      this.engine = engine;
      this.unbridge = TOPICS.map((topic) => engine.subscribe(topic, () => this.emit(topic)));
      this.emitAll();
    });
    this.chain = started.catch(() => {});
    this.startPromise = started;
    started.catch(() => {
      if (this.startPromise === started) {
        this.startPromise = null;
        this.wanted = null;
      }
    });
    return started;
  };

  stop = (options?: { flushTimeoutMs?: number }): Promise<void> => {
    this.wanted = null;
    this.startPromise = null;
    const stopped = this.chain.then(() => this.shutdown(options));
    this.chain = stopped.catch(() => {});
    return stopped;
  };

  private async shutdown(options?: { flushTimeoutMs?: number }): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    try {
      await engine.stop(options);
    } finally {
      this.unbridge.forEach((off) => off());
      this.unbridge = [];
      this.engine = null;
      this.resumeCache = null;
      this.emitAll();
    }
  }

  requestSync = (): void => {
    this.engine?.requestSync();
  };

  /** The running engine, waiting for a start that is in progress. */
  private async ready(): Promise<Engine> {
    if (!this.engine && this.startPromise) await this.startPromise.catch(() => {});
    if (!this.engine || this.engine.isClosed) throw new SyncError('not_started', 'You are signed out. Sign in to continue.');
    return this.engine;
  }

  // ───────────────────────────── SyncApi ─────────────────────────────

  readonly decks: SyncApi['decks'] = {
    create: async (input) => (await this.ready()).decks.create(input),
    update: async (id, patch) => (await this.ready()).decks.update(id, patch),
    remove: async (id) => (await this.ready()).decks.remove(id),
    get: async (id) => (await this.ready()).decks.get(id),
  };

  readonly cards: SyncApi['cards'] = {
    create: async (deckId, input, options) => (await this.ready()).cards.create(deckId, input, options),
    update: async (id, patch) => (await this.ready()).cards.update(id, patch),
    remove: async (id) => (await this.ready()).cards.remove(id),
    setOrder: async (deckId, orderedCardIds) => (await this.ready()).cards.setOrder(deckId, orderedCardIds),
    review: async (cardId, quality) => (await this.ready()).cards.review(cardId, quality),
    list: async (deckId) => (await this.ready()).cards.list(deckId),
  };

  readonly quizzes: SyncApi['quizzes'] = {
    create: async (input) => (await this.ready()).quizzes.create(input),
    update: async (id, patch) => (await this.ready()).quizzes.update(id, patch),
    remove: async (id) => (await this.ready()).quizzes.remove(id),
    get: async (id) => (await this.ready()).quizzes.get(id),
    recordAttempt: async (input) => (await this.ready()).quizzes.recordAttempt(input),
  };

  readonly sessions: SyncApi['sessions'] = {
    completeFlashcards: async (input) => (await this.ready()).sessions.completeFlashcards(input),
  };

  readonly conflicts: SyncApi['conflicts'] = {
    resolve: async (conflictId, choice) => (await this.ready()).conflicts.resolve(conflictId, choice),
    history: async (query) => (await this.ready()).conflicts.history(query),
    restore: async (historyId) => (await this.ready()).conflicts.restore(historyId),
  };

  readonly uploads: SyncApi['uploads'] = {
    enqueue: async (files, options) => (await this.ready()).uploadQueue.enqueue(files, options),
    retry: async (id) => (await this.ready()).uploadQueue.retry(id),
    remove: async (id) => (await this.ready()).uploadQueue.remove(id),
  };

  readonly drafts: SyncApi['drafts'] = {
    get: async <T,>(key: string) => (await this.ready()).drafts.get<T>(key),
    // A caller that awaits wants the value on disk now, not after the typing debounce.
    set: async <T,>(key: string, value: T) => {
      const { drafts } = await this.ready();
      const saved = drafts.set(key, value);
      void drafts.flush();
      return saved;
    },
    remove: async (key) => {
      const { drafts } = await this.ready();
      const removed = drafts.remove(key);
      void drafts.flush();
      return removed;
    },
  };

  // ───────────────────────────── snapshots for hooks ─────────────────────────────

  subscribe(topic: Topic, listener: () => void): () => void {
    this.listeners[topic].add(listener);
    return () => this.listeners[topic].delete(listener);
  }

  private emit(topic: Topic): void {
    for (const listener of [...this.listeners[topic]]) listener();
  }

  private emitAll(): void {
    TOPICS.forEach((topic) => this.emit(topic));
  }

  /** Called in every tab when a queued file has reached the server. */
  onUploadComplete(listener: () => void): () => void {
    this.uploadListeners.add(listener);
    return () => this.uploadListeners.delete(listener);
  }

  liveDecks(): Live<Deck[]> {
    return this.engine?.liveDecks() ?? LOADING_DECKS;
  }

  liveDeck(id: string | undefined): Live<Deck | null> {
    return this.engine && id ? this.engine.liveDeck(id) : LOADING_DECK;
  }

  liveCards(deckId: string | undefined): Live<Card[]> {
    return this.engine && deckId ? this.engine.liveCards(deckId) : LOADING_CARDS;
  }

  liveQuizzes(): Live<Quiz[]> {
    return this.engine?.liveQuizzes() ?? LOADING_QUIZZES;
  }

  liveQuiz(id: string | undefined): Live<Quiz | null> {
    return this.engine && id ? this.engine.liveQuiz(id) : LOADING_QUIZ;
  }

  openConflicts(scope: ConflictSection | { deckId: string }): SyncConflict[] {
    return this.engine?.openConflicts(scope) ?? NO_CONFLICTS;
  }

  status(): SyncStatus {
    if (this.engine) return this.engine.status();
    const online = typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine;
    if (!this.idleStatus || this.idleStatus.online !== online) {
      this.idleStatus = { state: online ? 'saved' : 'offline', online, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null };
    }
    return this.idleStatus;
  }

  uploadList(): QueuedUpload[] {
    return this.engine?.uploadList() ?? NO_UPLOADS;
  }

  attentionItems(): AttentionItem[] {
    return this.engine?.attentionItems() ?? NO_ATTENTION;
  }

  dismissAttention = async (id: string): Promise<void> => (await this.ready()).dismissAttention(id);

  draftSnapshot(key: string): DraftSnapshot {
    if (!this.engine || this.engine.isClosed) return DRAFT_NOT_READY;
    return this.engine.drafts.peek(key) ?? DRAFT_ABSENT;
  }

  /** Synchronous write used by `useDraft`; ignored until the stored value has been read. */
  setDraft(key: string, value: unknown): void {
    if (!this.engine || this.engine.isClosed) return;
    this.engine.drafts.set(key, value).catch(() => {
      /* the value stays in memory and is written with the next change */
    });
  }

  clearDraft(key: string): void {
    if (!this.engine || this.engine.isClosed) return;
    this.engine.drafts.remove(key).catch(() => {});
  }

  resumeItems(): ResumeItem[] {
    const engine = this.engine;
    if (!engine || engine.isClosed) return NO_RESUME;
    const version = engine.drafts.version;
    if (this.resumeCache && this.resumeCache.engine === engine && this.resumeCache.version === version) return this.resumeCache.items;
    const items = engine.drafts
      .entries(RESUME_PREFIX)
      .map((record) => record.value)
      .filter(isResumeItem)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const previous = this.resumeCache?.engine === engine ? this.resumeCache.items : null;
    const stable = previous && JSON.stringify(previous) === JSON.stringify(items) ? previous : items;
    this.resumeCache = { engine, version, items: stable };
    return stable;
  }

  setResumeItem = (item: ResumeItem): void => {
    void this.ready()
      .then((engine) => engine.drafts.set(`${RESUME_PREFIX}${item.kind}:${item.id}`, item))
      .catch(() => {});
  };

  clearResumeItem = (kind: ResumeItem['kind'], id: string): void => {
    void this.ready()
      .then((engine) => engine.drafts.remove(`${RESUME_PREFIX}${kind}:${id}`))
      .catch(() => {});
  };
}

export const syncClient = new SyncClient();
