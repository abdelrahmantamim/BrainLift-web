/**
 * Public surface of the offline-first data layer.
 *
 * Screens import ONLY from `@/sync` (index.ts), which exports a `sync` object
 * implementing `SyncApi` plus the hooks declared in `SyncHooks`. Nothing in a
 * page or component talks to IndexedDB, the outbox or `/api/sync/*` directly.
 *
 * Behaviour is specified in docs/OFFLINE_SYNC.md. The short version every
 * caller can rely on:
 *   - every mutation resolves once the change is DURABLE ON THIS DEVICE
 *     (written to IndexedDB together with its outbox entry); it never waits
 *     for the network and never fails because the device is offline;
 *   - hooks re-render from the local store immediately after a mutation, and
 *     again when background sync brings in changes from other devices;
 *   - ids are UUIDs generated on the device.
 */

// ───────────────────────────── entities ─────────────────────────────

export interface Deck {
  id: string;
  name: string;
  category: string | null;
  tags: string[];
  language: string | null;
  fileId: string | null;
  fileName: string | null;
  createdAt: string;
  lastReviewed: string | null;
  /** Derived locally from the deck's cards. */
  cardCount: number;
  /** Cards whose `nextDue` is now or in the past (cards never reviewed are due). */
  dueCount: number;
  /** True while this device has changes for the deck that the server has not confirmed. */
  pending: boolean;
  /** Open conflicts on the deck itself or on any of its cards. */
  conflictCount: number;
}

export interface Card {
  id: string;
  deckId: string;
  question: string;
  answer: string;
  citation: string | null;
  /** Sort key within the deck (ascending). */
  position: number;
  easeFactor: number;
  interval: number;
  repetitions: number;
  nextDue: string | null;
  lastReviewed: string | null;
  createdAt: string;
  pending: boolean;
  conflictId: string | null;
}

export interface QuizQuestion {
  id: string;
  question: string;
  options: string[];
  /** Index into `options`. */
  correctAnswer: number;
  explanation?: string;
}

export interface QuizStats {
  attempts: number;
  /** Best score as a percentage 0–100, or null if never attempted. */
  bestScore: number | null;
  lastAttempt: string | null;
}

export interface Quiz {
  id: string;
  title: string;
  description: string | null;
  questions: QuizQuestion[];
  tags: string[];
  category: string | null;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  sourceType: string | null;
  createdAt: string;
  stats: QuizStats;
  pending: boolean;
  conflictId: string | null;
}

// ───────────────────────────── inputs ─────────────────────────────

export interface NewCardInput {
  question: string;
  answer: string;
  citation?: string | null;
}

export interface NewDeckInput {
  name: string;
  category?: string | null;
  tags?: string[];
  cards?: NewCardInput[];
}

export type DeckPatch = Partial<Pick<Deck, 'name' | 'category' | 'tags'>>;
export type CardPatch = Partial<Pick<Card, 'question' | 'answer' | 'citation'>>;

export interface NewQuizInput {
  title: string;
  description?: string | null;
  /** Questions without an id are given one. */
  questions: Array<Omit<QuizQuestion, 'id'> & { id?: string }>;
  tags?: string[];
  category?: string | null;
  difficulty?: Quiz['difficulty'];
}

export type QuizPatch = Partial<Pick<Quiz, 'title' | 'description' | 'questions' | 'tags' | 'category' | 'difficulty'>>;

/** SM-2 quality, the same scale `utils/spacedRepetition.ts` uses. */
export type ReviewQuality = 0 | 1 | 2 | 3 | 4 | 5;

export interface FlashcardSessionInput {
  /**
   * Optional stable id (a UUID) for this session. Recording the same id twice
   * counts once, on this device and on the server, so a caller that keeps the
   * id in a draft can safely record again after a crash.
   */
  id?: string;
  deckId: string;
  /** Ids of the cards reviewed, in order. */
  cardIds: string[];
  correctAnswers: number;
  startTime: string;
  endTime: string;
}

export interface QuizAttemptInput {
  /**
   * Optional stable id (a UUID) for this attempt. Recording the same id twice
   * counts once, on this device and on the server.
   */
  id?: string;
  quizId: string;
  /** Percentage 0–100. */
  score: number;
  totalQuestions: number;
  answers: Array<{ questionId: string; selectedOption: number; isCorrect: boolean }>;
  timeSpent: number;
  startTime: string;
  endTime: string;
}

// ───────────────────────────── conflicts ─────────────────────────────

export type ConflictSection = 'flashcards' | 'quizzes';
export type ConflictReason = 'edit_edit' | 'edit_delete' | 'delete_edit' | 'parent_deleted' | 'create_collision';

export interface ConflictCopy<T = Record<string, unknown>> {
  /** `'current'` for the copy that is live on the server, otherwise the candidate id. */
  id: string;
  /** e.g. "This device", "Chrome on Windows", "Current version". */
  label: string;
  /** When that copy was made (ISO). */
  at: string;
  /** True when this copy says "delete the item". `data` then holds the last known content. */
  deleted: boolean;
  data: T;
}

export interface SyncConflict {
  id: string;
  entity: 'deck' | 'card' | 'quiz';
  entityId: string;
  /** The deck a conflicted card belongs to; null for decks and quizzes. */
  deckId: string | null;
  section: ConflictSection;
  reason: ConflictReason;
  /** Content fields that differ between the copies. */
  fields: string[];
  /** `copies[0]` is always the current copy. */
  copies: ConflictCopy[];
  createdAt: string;
}

/** A copy id from `SyncConflict.copies`, or keep every copy as its own item. */
export type ConflictChoice = { keep: string } | { keep: 'all' };

export interface HistoryEntry {
  id: string;
  entity: 'deck' | 'card' | 'quiz';
  entityId: string;
  reason: 'conflict_unchosen' | 'conflict_replaced' | 'deleted';
  label: string;
  at: string;
  data: Record<string, unknown>;
}

// ───────────────────────────── status / uploads ─────────────────────────────

export interface SyncStatus {
  /**
   * saved    – nothing waiting                       → header: "All changes saved"
   * saving   – changes are being sent                → header: "Saving…"
   * offline  – changes are safe on this device only  → header: "Saved on this device"
   * paused   – signed out / session expired; changes are kept
   */
  state: 'saved' | 'saving' | 'offline' | 'paused';
  online: boolean;
  pendingChanges: number;
  pendingUploads: number;
  /** Changes the server permanently refused. Kept locally, shown in the review section. */
  needsAttention: number;
  lastSyncedAt: number | null;
}

export interface QueuedUpload {
  id: string;
  name: string;
  size: number;
  type: string;
  folderId: string | null;
  status: 'waiting' | 'uploading' | 'failed';
  /** Present when status is 'failed'. */
  error?: string;
  queuedAt: number;
}

// ───────────────────────────── the API ─────────────────────────────

export interface SyncApi {
  /** Open the signed-in user's local database and start background sync. Idempotent. */
  start(userId: string): Promise<void>;
  /**
   * Stop syncing and close the database (sign-out). Tries to send pending
   * changes for up to `flushTimeoutMs` first. Unsent changes, queued uploads
   * and drafts are KEPT for this user; fully synced cached copies are removed.
   */
  stop(options?: { flushTimeoutMs?: number }): Promise<void>;
  /** Ask for a sync soon (it also runs on its own). Never throws. */
  requestSync(): void;

  decks: {
    create(input: NewDeckInput): Promise<Deck>;
    update(id: string, patch: DeckPatch): Promise<void>;
    remove(id: string): Promise<void>;
    get(id: string): Promise<Deck | null>;
  };
  cards: {
    /** `afterCardId: null` puts the card first; omitted puts it last. */
    create(deckId: string, input: NewCardInput, options?: { id?: string; afterCardId?: string | null }): Promise<Card>;
    update(id: string, patch: CardPatch): Promise<void>;
    remove(id: string): Promise<void>;
    /** Set the complete order of a deck (reorder, shuffle, undo of either). Ids not in the deck are ignored. */
    setOrder(deckId: string, orderedCardIds: string[]): Promise<void>;
    /** Record one rating. Computes the next schedule (SM-2) and stores it with the review. */
    review(cardId: string, quality: ReviewQuality): Promise<Card>;
    list(deckId: string): Promise<Card[]>;
  };
  quizzes: {
    create(input: NewQuizInput): Promise<Quiz>;
    update(id: string, patch: QuizPatch): Promise<void>;
    remove(id: string): Promise<void>;
    get(id: string): Promise<Quiz | null>;
    /** Record a finished attempt (exactly once, awards XP once). */
    recordAttempt(input: QuizAttemptInput): Promise<void>;
  };
  sessions: {
    /** Record a completed flashcard study session (exactly once, awards XP once). */
    completeFlashcards(input: FlashcardSessionInput): Promise<void>;
  };
  conflicts: {
    resolve(conflictId: string, choice: ConflictChoice): Promise<void>;
    /** Online only. */
    history(query: { section: ConflictSection } | { entity: 'deck' | 'card' | 'quiz'; entityId: string }): Promise<HistoryEntry[]>;
    /** Online only. Brings a history entry back as a new item. */
    restore(historyId: string): Promise<void>;
  };
  uploads: {
    /** Stores the files on the device and uploads them when a connection is available. */
    enqueue(files: File[], options?: { folderId?: string | null }): Promise<QueuedUpload[]>;
    retry(id: string): Promise<void>;
    remove(id: string): Promise<void>;
  };
  drafts: {
    get<T>(key: string): Promise<T | undefined>;
    set<T>(key: string, value: T): Promise<void>;
    remove(key: string): Promise<void>;
  };
}

export interface Live<T> {
  data: T;
  /** True only until the first read from the local store completes. */
  loading: boolean;
}

/**
 * Hooks exported from `@/sync`. All of them read the local store and
 * re-render when it changes (this tab, another tab, or background sync).
 */
export interface SyncHooks {
  useDecks(): Live<Deck[]>;
  useDeck(id: string | undefined): Live<Deck | null>;
  /** Cards of a deck ordered by `position`. */
  useDeckCards(deckId: string | undefined): Live<Card[]>;
  useQuizzes(): Live<Quiz[]>;
  useQuiz(id: string | undefined): Live<Quiz | null>;
  /** Open conflicts for a section, or for one deck (its own and its cards'). */
  useConflicts(scope: ConflictSection | { deckId: string }): SyncConflict[];
  useSyncStatus(): SyncStatus;
  /** True when the last network attempt succeeded and the browser reports a connection. */
  useOnline(): boolean;
  useUploadQueue(): QueuedUpload[];
  /**
   * Continuously persisted UI state (per user). Behaves like `useState`, but
   * the value survives navigation, reload, tab close and crash. `ready` is
   * false until the stored value has been read; render a placeholder until
   * then so a restored value is never overwritten by the initial one.
   */
  useDraft<T>(key: string, initial: T): { value: T; setValue: (next: T | ((previous: T) => T)) => void; clear: () => void; ready: boolean };
}
