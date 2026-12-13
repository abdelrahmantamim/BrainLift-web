// Wire format of /api/sync/* (camelCase everywhere). The behaviour behind it
// is specified in docs/OFFLINE_SYNC.md; section numbers below refer to it.

export type SyncEntity = 'deck' | 'card' | 'quiz';

// ───────────────────────────── entity data (§3) ─────────────────────────────

export interface DeckData {
  name: string;
  category: string | null;
  tags: string[];
  language: string | null;
  fileId: string | null;
  fileName: string | null;
  createdAt: string;
  lastReviewed: string | null;
}

export interface CardData {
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
}

export interface SyncQuizQuestion {
  /** Stable string id; assigned the first time the quiz passes through sync. */
  id: string;
  question: string;
  options: string[];
  /** Index into `options`. */
  correctAnswer: number;
  explanation?: string;
}

export interface SyncQuizStats {
  attempts: number;
  /** Best score as a percentage 0–100, or null if never attempted. */
  bestScore: number | null;
  lastAttempt: string | null;
}

export type SyncQuizDifficulty = 'easy' | 'medium' | 'hard';

export interface QuizData {
  title: string;
  description: string | null;
  questions: SyncQuizQuestion[];
  tags: string[];
  category: string | null;
  difficulty: SyncQuizDifficulty | null;
  sourceType: string | null;
  createdAt: string;
  /** Read-only: computed by the server from the recorded attempts. */
  stats: SyncQuizStats;
}

export interface SyncEntityData {
  deck: DeckData;
  card: CardData;
  quiz: QuizData;
}

/** The fields a device may send for an entity (everything except server-computed ones). */
export interface SyncEntityFields {
  deck: DeckData;
  card: CardData;
  quiz: Omit<QuizData, 'stats'>;
}

// ───────────────────────────── operations (§4.1) ─────────────────────────────

interface OpBase {
  /** Generated once, when the student makes the change; makes a re-sent op a `duplicate`. */
  opId: string;
  /** Device clock (ISO). Informational except for reviews. */
  at: string;
}

interface PutOpOf<E extends SyncEntity> extends OpBase {
  kind: 'put';
  entity: E;
  id: string;
  /** Every field of the item. */
  patch: Partial<SyncEntityFields[E]>;
  base?: Partial<SyncEntityFields[E]>;
}

interface PatchOpOf<E extends SyncEntity> extends OpBase {
  kind: 'patch';
  entity: E;
  id: string;
  /** The changed fields. */
  patch: Partial<SyncEntityFields[E]>;
  /** For each changed field, the value this device saw before the change. */
  base?: Partial<SyncEntityFields[E]>;
}

/** What a deleting device saw in a deck: card id → its content. */
export type DeckDeleteCards = Record<string, { question: string; answer: string }>;

interface DeleteOpOf<E extends SyncEntity> extends OpBase {
  kind: 'delete';
  entity: E;
  id: string;
  /** Every content field of the item as the device saw it; for a deck also its cards. */
  base?: Partial<SyncEntityFields[E]> & (E extends 'deck' ? { cards?: DeckDeleteCards } : unknown);
}

export type PutOp = { [E in SyncEntity]: PutOpOf<E> }[SyncEntity];
export type PatchOp = { [E in SyncEntity]: PatchOpOf<E> }[SyncEntity];
export type DeleteOp = { [E in SyncEntity]: DeleteOpOf<E> }[SyncEntity];
export type EntityOp = PutOp | PatchOp | DeleteOp;

export interface ReviewSchedule {
  easeFactor: number;
  interval: number;
  repetitions: number;
  nextDue: string | null;
}

/** SM-2 quality. */
export type ReviewQuality = 0 | 1 | 2 | 3 | 4 | 5;

export interface ReviewOp extends OpBase {
  kind: 'review';
  /** The card that was rated. */
  id: string;
  quality: ReviewQuality;
  /** `at` is when the card was reviewed; the latest review sets the schedule. */
  schedule: ReviewSchedule;
}

export interface FlashcardSessionOp extends OpBase {
  kind: 'flashcard_session';
  /** Completion id; XP is awarded once per id. */
  id: string;
  deckId: string;
  cardIds: string[];
  correctAnswers: number;
  startTime: string;
  endTime: string;
}

export interface QuizAttemptAnswer {
  questionId: string;
  selectedOption: number;
  isCorrect: boolean;
}

export interface QuizAttemptOp extends OpBase {
  kind: 'quiz_attempt';
  /** Attempt id; recorded once per id. */
  id: string;
  quizId: string;
  /** Percentage 0–100. */
  score: number;
  totalQuestions: number;
  answers: QuizAttemptAnswer[];
  /** Seconds. */
  timeSpent: number;
  startTime: string;
  endTime: string;
}

/** `'current'`, a candidate id, or `'all'` to keep every copy as its own item (§6.3). */
export type ResolveChoice = 'current' | 'all' | (string & {});

export interface ResolveOp extends OpBase {
  kind: 'resolve';
  conflictId: string;
  choice: ResolveChoice;
}

export type Op = EntityOp | ReviewOp | FlashcardSessionOp | QuizAttemptOp | ResolveOp;
export type OpKind = Op['kind'];

// ───────────────────────────── changes and conflicts ─────────────────────────────

interface ChangeOf<E extends SyncEntity> {
  entity: E;
  id: string;
  /** From the per-user counter; a pull cursor is the highest version seen. */
  version: number;
  deleted: boolean;
  data: SyncEntityData[E];
}

export type Change = { [E in SyncEntity]: ChangeOf<E> }[SyncEntity];
export type DeckChange = ChangeOf<'deck'>;
export type CardChange = ChangeOf<'card'>;
export type QuizChange = ChangeOf<'quiz'>;

export type ConflictReason = 'edit_edit' | 'edit_delete' | 'delete_edit' | 'parent_deleted' | 'create_collision';

interface ConflictOf<E extends SyncEntity> {
  id: string;
  entity: E;
  entityId: string;
  /** The deck a conflicted card belongs to; null for decks and quizzes. */
  deckId: string | null;
  reason: ConflictReason;
  /** Content fields that differ between the copies. */
  fields: string[];
  createdAt: string;
  /** The copy that is live on the server. `deleted` means the live state is "deleted"; `data` is then the last content. */
  current: {
    deleted: boolean;
    data: SyncEntityData[E];
    at: string;
    deviceId: string | null;
    deviceLabel: string | null;
  };
  /** One complete copy per other device, as that device intended the item. */
  candidates: Array<{
    id: string;
    deviceId: string | null;
    deviceLabel: string | null;
    at: string;
    deleted: boolean;
    data: SyncEntityData[E];
  }>;
}

export type Conflict = { [E in SyncEntity]: ConflictOf<E> }[SyncEntity];

export type HistoryReason = 'conflict_unchosen' | 'conflict_replaced' | 'deleted';

interface HistoryEntryOf<E extends SyncEntity> {
  id: string;
  entity: E;
  entityId: string;
  reason: HistoryReason;
  deviceLabel: string | null;
  at: string;
  data: SyncEntityData[E];
}

export type HistoryEntry = { [E in SyncEntity]: HistoryEntryOf<E> }[SyncEntity];

// ───────────────────────────── results (§4.2) ─────────────────────────────

/**
 * applied   – applied; nobody else had changed the item
 * merged    – applied on top of another device's change to different fields
 * noop      – nothing to do
 * duplicate – this opId was processed before; the original result is returned
 * conflict  – not applied; the device's copy was stored as a candidate
 * rejected  – permanently invalid; never retried
 */
export type ResultStatus = 'applied' | 'merged' | 'noop' | 'duplicate' | 'conflict' | 'rejected';

export interface Result {
  opId: string;
  status: ResultStatus;
  record?: Change;
  records?: Change[];
  conflict?: Conflict;
  error?: { code: string; message: string };
}

// ───────────────────────────── endpoints ─────────────────────────────

export const SYNC_MAX_OPS_PER_PUSH = 100;
export const SYNC_MAX_PULL_LIMIT = 500;

/** POST /api/sync/push */
export interface PushRequest {
  deviceId: string;
  deviceLabel: string;
  /** At most `SYNC_MAX_OPS_PER_PUSH`, applied in order. */
  ops: Op[];
}

export interface PushResponse {
  results: Result[];
}

/** GET /api/sync/pull?cursor=<n>&limit=<n> */
export interface PullResponse {
  changes: Change[];
  /** Every open conflict for the user, on every pull. */
  conflicts: Conflict[];
  cursor: number;
  hasMore: boolean;
}

export type ConflictSection = 'flashcards' | 'quizzes';

/** GET /api/sync/history?section=…  or  ?entity=…&entityId=… */
export type HistoryQuery = { section: ConflictSection } | { entity: SyncEntity; entityId: string };

export interface HistoryResponse {
  entries: HistoryEntry[];
}

/** POST /api/sync/history/:id/restore */
export interface RestoreResponse {
  records: Change[];
}
