/**
 * Internal types of the sync engine: the wire format of /api/sync/*, what is
 * kept in IndexedDB, and the three seams the core is written against
 * (storage, transport, platform) so that it runs unchanged in a browser tab
 * and in a Node test.
 */

export type EntityKind = 'deck' | 'card' | 'quiz';
export type Data = Record<string, unknown>;

// ───────────────────────────── wire format ─────────────────────────────

export interface EntityOp {
  opId: string;
  kind: 'put' | 'patch' | 'delete';
  entity: EntityKind;
  id: string;
  patch?: Data;
  base?: Data;
  at: string;
}

export interface ReviewSchedule {
  easeFactor: number;
  interval: number;
  repetitions: number;
  nextDue: string | null;
}

export interface ReviewOp {
  opId: string;
  kind: 'review';
  id: string;
  quality: number;
  at: string;
  schedule: ReviewSchedule;
}

export interface FlashcardSessionOp {
  opId: string;
  kind: 'flashcard_session';
  id: string;
  deckId: string;
  cardIds: string[];
  correctAnswers: number;
  startTime: string;
  endTime: string;
  at: string;
}

export interface QuizAttemptOp {
  opId: string;
  kind: 'quiz_attempt';
  id: string;
  quizId: string;
  score: number;
  totalQuestions: number;
  answers: unknown[];
  timeSpent: number;
  startTime: string;
  endTime: string;
  at: string;
}

export interface ResolveOp {
  opId: string;
  kind: 'resolve';
  conflictId: string;
  /** 'current', a candidate id, or 'all'. */
  choice: string;
  at: string;
}

export type Op = EntityOp | ReviewOp | FlashcardSessionOp | QuizAttemptOp | ResolveOp;

export interface Change {
  entity: EntityKind;
  id: string;
  version: number;
  deleted: boolean;
  data: Data;
}

export interface WireConflict {
  id: string;
  entity: EntityKind;
  entityId: string;
  deckId: string | null;
  reason: string;
  fields: string[];
  createdAt: string;
  current: { deleted: boolean; data: Data; at: string; deviceId?: string | null; deviceLabel?: string | null };
  candidates: Array<{ id: string; deviceId?: string | null; deviceLabel?: string | null; at: string; deleted: boolean; data: Data }>;
}

export type ResultStatus = 'applied' | 'merged' | 'noop' | 'duplicate' | 'conflict' | 'rejected';

export interface Result {
  opId: string;
  status: ResultStatus | string;
  /** On a `duplicate`: what the op's first delivery was answered with. */
  originalStatus?: ResultStatus | string;
  record?: Change;
  records?: Change[];
  conflict?: WireConflict;
  error?: { code?: string; message?: string };
}

export interface PushRequest {
  deviceId: string;
  deviceLabel: string;
  ops: Op[];
}

export interface PushResponse {
  results: Result[];
}

export interface PullResponse {
  changes: Change[];
  conflicts: WireConflict[];
  cursor: number;
  hasMore: boolean;
}

export interface WireHistoryEntry {
  id: string;
  entity: EntityKind;
  entityId: string;
  reason: 'conflict_unchosen' | 'conflict_replaced' | 'deleted';
  deviceLabel?: string | null;
  at: string;
  data: Data;
}

export type HistoryQuery = { section: 'flashcards' | 'quizzes' } | { entity: EntityKind; entityId: string };

// ───────────────────────────── stored records ─────────────────────────────

export interface Copy {
  deleted: boolean;
  data: Data;
}

export interface ServerCopy extends Copy {
  version: number;
}

/**
 * One synced item. `server` is the last copy received from the server,
 * `local` is what the screens show: the server copy with this device's
 * outbox applied on top. A deleted item keeps its data so that re-creating
 * it under the same id (undo) restores everything, schedule included.
 */
export interface EntityRecord {
  key: string;
  entity: EntityKind;
  id: string;
  server: ServerCopy | null;
  local: Copy | null;
}

export interface OutboxEntry {
  seq: number;
  op: Op;
  /** Keys of the entity records whose local view this op changes. */
  targets: string[];
  /**
   * The server has confirmed the op but the confirming copy has not been
   * pulled yet. Such an entry is not sent again and does not count as
   * pending; it stays only so the local view keeps showing its effect until
   * the pull that contains it.
   */
  acked?: boolean;
  /** For `resolve`: the copy the student chose, shown until the server's answer arrives. */
  hint?: { key: string; deleted: boolean; data: Data };
}

export interface AttentionEntry {
  opId: string;
  op: Op;
  targets: string[];
  error: { code: string; message: string };
  at: number;
}

export interface UploadRecord {
  id: string;
  name: string;
  size: number;
  type: string;
  folderId: string | null;
  status: 'waiting' | 'uploading' | 'failed';
  error?: string;
  queuedAt: number;
}

export interface DraftRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

// ───────────────────────────── storage seam ─────────────────────────────

export type StoreName = 'entities' | 'outbox' | 'conflicts' | 'attention' | 'drafts' | 'uploads' | 'uploadData' | 'meta';

export interface StorageTx {
  get<T>(store: StoreName, key: string | number): Promise<T | undefined>;
  getAll<T>(store: StoreName): Promise<T[]>;
  /** Queued in the transaction; a failure surfaces when the transaction completes. */
  put(store: StoreName, value: unknown, key?: string | number): void;
  delete(store: StoreName, key: string | number): void;
  clear(store: StoreName): void;
}

export interface SyncStorage {
  read<T>(stores: StoreName[], fn: (tx: StorageTx) => Promise<T>): Promise<T>;
  /** Resolves only after the transaction has committed; rejects (and writes nothing) otherwise. */
  write<T>(stores: StoreName[], fn: (tx: StorageTx) => Promise<T>): Promise<T>;
  close(): void;
}

// ───────────────────────────── transport seam ─────────────────────────────

export interface UploadPayload {
  /** The queue entry id; sent as the Idempotency-Key. */
  id: string;
  name: string;
  type: string;
  folderId: string | null;
  blob: Blob;
}

/**
 * Every method rejects with a `TransportError`. `owner` is the user the local
 * database belongs to; an implementation must refuse to send anything when
 * that is not the user it is signed in as.
 */
export interface SyncTransport {
  push(owner: string, request: PushRequest): Promise<PushResponse>;
  pull(owner: string, cursor: number, limit: number): Promise<PullResponse>;
  history(owner: string, query: HistoryQuery): Promise<{ entries: WireHistoryEntry[] }>;
  restore(owner: string, historyId: string): Promise<{ records: Change[] }>;
  uploadFile(owner: string, upload: UploadPayload, signal?: AbortSignal): Promise<void>;
}

/**
 * network – no answer (offline, DNS, timeout, captive portal) or HTTP 5xx: retry, treat as offline
 * busy    – HTTP 429: retry later, the connection itself is fine
 * auth    – HTTP 401 (or a session that is not the database owner's): pause, keep everything
 * refused – any other HTTP 4xx: the server understood and said no
 */
export type TransportErrorKind = 'network' | 'busy' | 'auth' | 'refused';

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly status: number | null;

  constructor(kind: TransportErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = 'TransportError';
    this.kind = kind;
    this.status = status;
  }
}

// ───────────────────────────── platform seam ─────────────────────────────

export interface SyncChannel {
  post(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  close(): void;
}

export interface SyncPlatform {
  now(): number;
  uuid(): string;
  random(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** What the browser reports (`navigator.onLine`). Not proof of a working connection. */
  isOnline(): boolean;
  onOnline(listener: () => void): () => void;
  onOffline(listener: () => void): () => void;
  onVisible(listener: () => void): () => void;
  /** Tab hidden or page being unloaded — the last chance to write. */
  onHidden(listener: () => void): () => void;
  /** Cross-tab mutual exclusion (Web Locks). Absent → the engine uses a timed lease in IndexedDB. */
  lock?<T>(name: string, fn: () => Promise<T>): Promise<T>;
  openChannel(name: string): SyncChannel | null;
}

// ───────────────────────────── errors ─────────────────────────────

export type SyncErrorCode = 'storage_full' | 'storage_failed' | 'not_found' | 'invalid' | 'not_started' | 'offline' | 'wrong_user';

/** What a rejected mutation carries. `message` is written for the screen. */
export class SyncError extends Error {
  readonly code: SyncErrorCode;

  constructor(code: SyncErrorCode, message: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}
