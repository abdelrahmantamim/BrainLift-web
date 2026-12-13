/**
 * The quiz editor's logic, with no React in it: the document being edited,
 * the operations on it, the diff that turns "what the editor shows" into
 * `sync.quizzes.update` patches, the three-way merge used when background
 * sync changes the quiz underneath an open editor, and the serialized queue
 * that issues the patches.
 *
 * Everything here is deterministic and synchronous except `CommitQueue`,
 * whose only asynchrony is the `commit` function it is given.
 */
import type { Quiz, QuizPatch, QuizQuestion } from '@/sync/contract';
import type { UndoHistory } from '@/hooks/useUndoableState';

export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 6;
export const DEFAULT_OPTION_COUNT = 4;

/** A question as the editor holds it. `explanation` is always a string so equality is simple. */
export interface EditorQuestion {
  id: string;
  question: string;
  options: string[];
  correctAnswer: number;
  explanation: string;
}

/** The editable part of a quiz. One immutable value per undo step. */
export interface EditorDoc {
  title: string;
  /** `''` stands for "no description" (`null` in the store). */
  description: string;
  difficulty: Quiz['difficulty'];
  category: string | null;
  tags: string[];
  questions: EditorQuestion[];
}

export type DocField = keyof EditorDoc;
const DOC_FIELDS: DocField[] = ['title', 'description', 'difficulty', 'category', 'tags', 'questions'];

// ───────────────────────────── conversions ─────────────────────────────

export function toEditorQuestion(question: Partial<QuizQuestion> & { id: string }): EditorQuestion {
  const options = Array.isArray(question.options) ? question.options.map((option) => (typeof option === 'string' ? option : String(option ?? ''))) : [];
  const correctAnswer = Number.isInteger(question.correctAnswer) ? (question.correctAnswer as number) : 0;
  return {
    id: String(question.id),
    question: typeof question.question === 'string' ? question.question : '',
    options,
    correctAnswer,
    explanation: typeof question.explanation === 'string' ? question.explanation : '',
  };
}

export function toEditorDoc(quiz: Pick<Quiz, 'title' | 'description' | 'difficulty' | 'category' | 'tags' | 'questions'>): EditorDoc {
  return {
    title: quiz.title ?? '',
    description: quiz.description ?? '',
    difficulty: quiz.difficulty ?? null,
    category: quiz.category ?? null,
    tags: Array.isArray(quiz.tags) ? [...quiz.tags] : [],
    questions: (quiz.questions ?? []).map(toEditorQuestion),
  };
}

export function toQuizQuestion(question: EditorQuestion): QuizQuestion {
  const out: QuizQuestion = {
    id: question.id,
    question: question.question,
    options: [...question.options],
    correctAnswer: question.correctAnswer,
  };
  if (question.explanation !== '') out.explanation = question.explanation;
  return out;
}

export function blankQuestion(id: string): EditorQuestion {
  return { id, question: '', options: Array.from({ length: DEFAULT_OPTION_COUNT }, () => ''), correctAnswer: 0, explanation: '' };
}

// ───────────────────────────── equality ─────────────────────────────

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function questionEqual(a: EditorQuestion, b: EditorQuestion): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.question === b.question &&
      a.correctAnswer === b.correctAnswer &&
      a.explanation === b.explanation &&
      sameStrings(a.options, b.options))
  );
}

function questionsEqual(a: readonly EditorQuestion[], b: readonly EditorQuestion[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!questionEqual(a[i], b[i])) return false;
  return true;
}

function fieldEqual(field: DocField, a: EditorDoc, b: EditorDoc): boolean {
  if (field === 'tags') return sameStrings(a.tags, b.tags);
  if (field === 'questions') return questionsEqual(a.questions, b.questions);
  return a[field] === b[field];
}

export function docEqual(a: EditorDoc, b: EditorDoc): boolean {
  return a === b || DOC_FIELDS.every((field) => fieldEqual(field, a, b));
}

// ───────────────────────────── operations ─────────────────────────────
// Every operation returns the SAME object when it changes nothing, so a no-op
// never becomes an undo step or a commit.

export function setTitle(doc: EditorDoc, title: string): EditorDoc {
  return doc.title === title ? doc : { ...doc, title };
}

export function setDescription(doc: EditorDoc, description: string): EditorDoc {
  return doc.description === description ? doc : { ...doc, description };
}

export function setDifficulty(doc: EditorDoc, difficulty: Quiz['difficulty']): EditorDoc {
  return doc.difficulty === difficulty ? doc : { ...doc, difficulty };
}

export function setCategory(doc: EditorDoc, category: string | null): EditorDoc {
  const next = category === '' ? null : category;
  return doc.category === next ? doc : { ...doc, category: next };
}

export function setTags(doc: EditorDoc, tags: string[]): EditorDoc {
  const next = normalizeTags(tags);
  return sameStrings(doc.tags, next) ? doc : { ...doc, tags: next };
}

/** Trim, drop empties, drop case-insensitive duplicates (first spelling wins). */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.replace(/\s+/g, ' ').trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** Split free text typed into a tags field. Commas and new lines separate tags; spaces do not. */
export function parseTags(text: string): string[] {
  return normalizeTags(text.split(/[,\n]/));
}

export function addQuestion(doc: EditorDoc, id: string, question?: Partial<Omit<EditorQuestion, 'id'>>): EditorDoc {
  if (doc.questions.some((q) => q.id === id)) return doc;
  return { ...doc, questions: [...doc.questions, { ...blankQuestion(id), ...question, id }] };
}

export function removeQuestion(doc: EditorDoc, id: string): EditorDoc {
  if (!doc.questions.some((q) => q.id === id)) return doc;
  return { ...doc, questions: doc.questions.filter((q) => q.id !== id) };
}

function mapQuestion(doc: EditorDoc, id: string, change: (question: EditorQuestion) => EditorQuestion): EditorDoc {
  let changed = false;
  const questions = doc.questions.map((q) => {
    if (q.id !== id) return q;
    const next = change(q);
    if (next !== q && !questionEqual(next, q)) {
      changed = true;
      return next;
    }
    return q;
  });
  return changed ? { ...doc, questions } : doc;
}

export function setQuestionText(doc: EditorDoc, id: string, text: string): EditorDoc {
  return mapQuestion(doc, id, (q) => ({ ...q, question: text }));
}

export function setExplanation(doc: EditorDoc, id: string, text: string): EditorDoc {
  return mapQuestion(doc, id, (q) => ({ ...q, explanation: text }));
}

export function setOptionText(doc: EditorDoc, id: string, index: number, text: string): EditorDoc {
  return mapQuestion(doc, id, (q) => {
    if (index < 0 || index >= q.options.length) return q;
    const options = [...q.options];
    options[index] = text;
    return { ...q, options };
  });
}

export function setCorrectAnswer(doc: EditorDoc, id: string, index: number): EditorDoc {
  return mapQuestion(doc, id, (q) => (index < 0 || index >= q.options.length ? q : { ...q, correctAnswer: index }));
}

export function addOption(doc: EditorDoc, id: string): EditorDoc {
  return mapQuestion(doc, id, (q) => (q.options.length >= MAX_OPTIONS ? q : { ...q, options: [...q.options, ''] }));
}

export function removeOption(doc: EditorDoc, id: string, index: number): EditorDoc {
  return mapQuestion(doc, id, (q) => {
    if (q.options.length <= MIN_OPTIONS || index < 0 || index >= q.options.length) return q;
    const options = q.options.filter((_, i) => i !== index);
    // The marked answer follows its option; removing the marked option itself
    // falls back to the option that takes its place.
    let correctAnswer = q.correctAnswer;
    if (index < correctAnswer) correctAnswer -= 1;
    correctAnswer = Math.min(Math.max(correctAnswer, 0), options.length - 1);
    return { ...q, options, correctAnswer };
  });
}

/** Move a question by `delta` positions (−1 = up, +1 = down). Out-of-range moves are no-ops. */
export function moveQuestion(doc: EditorDoc, id: string, delta: number): EditorDoc {
  const from = doc.questions.findIndex((q) => q.id === id);
  if (from === -1) return doc;
  return moveQuestionTo(doc, id, from + delta);
}

export function moveQuestionTo(doc: EditorDoc, id: string, to: number): EditorDoc {
  const from = doc.questions.findIndex((q) => q.id === id);
  if (from === -1 || to < 0 || to >= doc.questions.length || to === from) return doc;
  const questions = [...doc.questions];
  const [moved] = questions.splice(from, 1);
  questions.splice(to, 0, moved);
  return { ...doc, questions };
}

/** Deterministic PRNG so a shuffle can run inside a (possibly re-run) state updater. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fisher–Yates over the questions. With two or more questions the result is
 * always a different order, so pressing Shuffle always does something.
 */
export function shuffleQuestions(doc: EditorDoc, random: () => number = Math.random): EditorDoc {
  const count = doc.questions.length;
  if (count < 2) return doc;
  const questions = [...doc.questions];
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.floor(random() * (i + 1)));
    [questions[i], questions[j]] = [questions[j], questions[i]];
  }
  if (questions.every((q, i) => q === doc.questions[i])) questions.push(questions.shift() as EditorQuestion);
  return { ...doc, questions };
}

// ───────────────────────────── typing ─────────────────────────────

/** A text field of the document, addressed so a burst of typing can be applied later. */
export type TextTarget =
  | { field: 'title' }
  | { field: 'description' }
  | { field: 'question'; id: string }
  | { field: 'explanation'; id: string }
  | { field: 'option'; id: string; index: number };

/** Keystrokes that have not yet become an undo step. */
export interface PendingText {
  target: TextTarget;
  value: string;
}

export function targetKey(target: TextTarget): string {
  switch (target.field) {
    case 'title':
    case 'description':
      return target.field;
    case 'option':
      return `option:${target.id}:${target.index}`;
    default:
      return `${target.field}:${target.id}`;
  }
}

export function readText(doc: EditorDoc, target: TextTarget): string {
  switch (target.field) {
    case 'title':
      return doc.title;
    case 'description':
      return doc.description;
    case 'question':
      return doc.questions.find((q) => q.id === target.id)?.question ?? '';
    case 'explanation':
      return doc.questions.find((q) => q.id === target.id)?.explanation ?? '';
    case 'option':
      return doc.questions.find((q) => q.id === target.id)?.options[target.index] ?? '';
  }
}

export function applyText(doc: EditorDoc, pending: PendingText): EditorDoc {
  const { target, value } = pending;
  switch (target.field) {
    case 'title':
      return setTitle(doc, value);
    case 'description':
      return setDescription(doc, value);
    case 'question':
      return setQuestionText(doc, target.id, value);
    case 'explanation':
      return setExplanation(doc, target.id, value);
    case 'option':
      return setOptionText(doc, target.id, target.index, value);
  }
}

// ───────────────────────────── validation ─────────────────────────────

/** Why a question cannot be asked yet. Empty when it is complete. */
export function questionIssues(question: Pick<EditorQuestion, 'question' | 'options' | 'correctAnswer'>): string[] {
  const issues: string[] = [];
  const options = Array.isArray(question.options) ? question.options : [];
  if (!question.question || !question.question.trim()) issues.push('The question text is empty.');
  if (options.length < MIN_OPTIONS) issues.push(`Add at least ${MIN_OPTIONS} options.`);
  if (options.length > MAX_OPTIONS) issues.push(`Use at most ${MAX_OPTIONS} options.`);
  const empty = options.filter((option) => typeof option !== 'string' || !option.trim()).length;
  if (empty > 0) issues.push(empty === 1 ? 'One option is empty.' : `${empty} options are empty.`);
  if (!Number.isInteger(question.correctAnswer) || question.correctAnswer < 0 || question.correctAnswer >= options.length) {
    issues.push('Mark the correct answer.');
  }
  return issues;
}

export function isQuestionValid(question: Pick<EditorQuestion, 'question' | 'options' | 'correctAnswer'>): boolean {
  return questionIssues(question).length === 0;
}

/**
 * The reason a quiz cannot be started, or `null` when it can. Saving is never
 * blocked by this — only starting is.
 */
export function startBlocker(quiz: { questions: Array<Pick<EditorQuestion, 'question' | 'options' | 'correctAnswer'>> }): string | null {
  const questions = quiz.questions ?? [];
  if (questions.length === 0) return 'This quiz has no questions yet. Add one before starting.';
  const invalid = questions.map((q, i) => (isQuestionValid(q) ? 0 : i + 1)).filter(Boolean);
  if (invalid.length === 0) return null;
  return invalid.length === 1
    ? `Question ${invalid[0]} is incomplete. Finish editing it before starting the quiz.`
    : `Questions ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''} are incomplete. Finish editing them before starting the quiz.`;
}

// ───────────────────────────── diff ─────────────────────────────

/**
 * The `sync.quizzes.update` patch that turns `committed` into `next`: only
 * the top-level fields that differ, `questions` as the complete new array.
 */
export function diffDoc(committed: EditorDoc, next: EditorDoc): QuizPatch {
  const patch: QuizPatch = {};
  if (committed.title !== next.title) patch.title = next.title;
  if (committed.description !== next.description) patch.description = next.description === '' ? null : next.description;
  if (committed.difficulty !== next.difficulty) patch.difficulty = next.difficulty;
  if (committed.category !== next.category) patch.category = next.category;
  if (!sameStrings(committed.tags, next.tags)) patch.tags = [...next.tags];
  if (!questionsEqual(committed.questions, next.questions)) patch.questions = next.questions.map(toQuizQuestion);
  return patch;
}

export function isEmptyPatch(patch: QuizPatch): boolean {
  return Object.keys(patch).length === 0;
}

/** What the store holds after `patch` is applied to `doc` (used by tests and the commit queue's model). */
export function applyPatch(doc: EditorDoc, patch: QuizPatch): EditorDoc {
  return toEditorDoc({
    title: patch.title ?? doc.title,
    description: 'description' in patch ? (patch.description ?? null) : doc.description,
    difficulty: 'difficulty' in patch ? (patch.difficulty ?? null) : doc.difficulty,
    category: 'category' in patch ? (patch.category ?? null) : doc.category,
    tags: patch.tags ?? doc.tags,
    questions: patch.questions ?? doc.questions.map(toQuizQuestion),
  });
}

// ───────────────────────────── three-way merge ─────────────────────────────

function mergeTags(base: readonly string[], remote: readonly string[], mine: readonly string[]): string[] {
  if (sameStrings(mine, base)) return [...remote];
  const removed = new Set(base.filter((tag) => !remote.includes(tag)));
  const added = remote.filter((tag) => !base.includes(tag) && !mine.includes(tag));
  return [...mine.filter((tag) => !removed.has(tag)), ...added];
}

function mergeQuestions(base: readonly EditorQuestion[], remote: readonly EditorQuestion[], mine: readonly EditorQuestion[]): EditorQuestion[] {
  if (questionsEqual(mine, base)) return [...remote];
  if (questionsEqual(remote, base)) return [...mine];

  const baseById = new Map(base.map((q) => [q.id, q]));
  const remoteById = new Map(remote.map((q) => [q.id, q]));
  const mineById = new Map(mine.map((q) => [q.id, q]));

  const kept = new Map<string, EditorQuestion>();
  for (const question of mine) {
    const inBase = baseById.get(question.id);
    const inRemote = remoteById.get(question.id);
    if (!inBase) {
      kept.set(question.id, question); // added here
    } else if (!inRemote) {
      // Removed elsewhere: gone, unless it was edited here — then this copy stays.
      if (!questionEqual(question, inBase)) kept.set(question.id, question);
    } else {
      kept.set(question.id, questionEqual(question, inBase) ? inRemote : question);
    }
  }
  for (const question of remote) {
    if (!baseById.has(question.id) && !mineById.has(question.id)) kept.set(question.id, question); // added elsewhere
  }

  const commonInBase = base.filter((q) => mineById.has(q.id)).map((q) => q.id);
  const commonInMine = mine.filter((q) => baseById.has(q.id)).map((q) => q.id);
  const reorderedHere = !sameStrings(commonInBase, commonInMine);
  const primary = (reorderedHere ? mine : remote).map((q) => q.id);
  const secondary = (reorderedHere ? remote : mine).map((q) => q.id);

  const order = primary.filter((id) => kept.has(id));
  const placed = new Set(order);
  secondary.forEach((id, index) => {
    if (placed.has(id) || !kept.has(id)) return;
    // After the nearest earlier neighbour that already has a place.
    let at = 0;
    for (let i = index - 1; i >= 0; i -= 1) {
      const neighbour = order.indexOf(secondary[i]);
      if (neighbour !== -1) {
        at = neighbour + 1;
        break;
      }
    }
    order.splice(at, 0, id);
    placed.add(id);
  });
  return order.map((id) => kept.get(id) as EditorQuestion);
}

/**
 * Bring a change made elsewhere (`base` → `remote`) into `mine`. Anything
 * `mine` changed relative to `base` is kept as it is; everything else follows
 * `remote`. Two identities hold and are tested: `merge3(b, r, b)` equals `r`
 * and `merge3(b, b, m)` equals `m`.
 */
export function merge3(base: EditorDoc, remote: EditorDoc, mine: EditorDoc): EditorDoc {
  if (docEqual(base, remote)) return mine;
  const merged: EditorDoc = {
    title: mine.title === base.title ? remote.title : mine.title,
    description: mine.description === base.description ? remote.description : mine.description,
    difficulty: mine.difficulty === base.difficulty ? remote.difficulty : mine.difficulty,
    category: mine.category === base.category ? remote.category : mine.category,
    tags: mergeTags(base.tags, remote.tags, mine.tags),
    questions: mergeQuestions(base.questions, remote.questions, mine.questions),
  };
  return docEqual(merged, mine) ? mine : merged;
}

// ───────────────────────────── history with remote changes ─────────────────────────────

/** A change background sync made to the stored quiz while the editor was open (or closed with a draft). */
export interface Rebase {
  base: EditorDoc;
  remote: EditorDoc;
}

/**
 * One undo step. `epoch` is how many rebases the snapshot already includes;
 * later ones are applied when the snapshot is looked at. The history itself
 * is never rewritten, so a remote change can never race with a click.
 */
export interface Snapshot {
  doc: EditorDoc;
  epoch: number;
}

export function viewSnapshot(snapshot: Snapshot, rebases: readonly Rebase[]): EditorDoc {
  let doc = snapshot.doc;
  for (let i = Math.max(0, snapshot.epoch); i < rebases.length; i += 1) doc = merge3(rebases[i].base, rebases[i].remote, doc);
  return doc;
}

/** The value for the undo history after `operation`, or the same snapshot when nothing changed. */
export function editSnapshot(snapshot: Snapshot, rebases: readonly Rebase[], operation: (doc: EditorDoc) => EditorDoc): Snapshot {
  const current = viewSnapshot(snapshot, rebases);
  const next = operation(current);
  if (next === current || docEqual(next, current)) return snapshot;
  return { doc: next, epoch: rebases.length };
}

// ───────────────────────────── draft ─────────────────────────────

export const EDITOR_DRAFT_VERSION = 1;

/** What `quiz-edit:<id>` holds: enough to reopen the editor exactly as it was. */
export interface EditorDraft {
  v: typeof EDITOR_DRAFT_VERSION;
  quizId: string;
  history: UndoHistory<Snapshot>;
  rebases: Rebase[];
  /** The stored quiz as the editor last knew it. */
  committed: EditorDoc;
  pending: PendingText | null;
}

function isDoc(value: unknown): value is EditorDoc {
  const doc = value as Partial<EditorDoc> | null;
  return (
    typeof doc === 'object' &&
    doc !== null &&
    typeof doc.title === 'string' &&
    typeof doc.description === 'string' &&
    Array.isArray(doc.tags) &&
    Array.isArray(doc.questions) &&
    doc.questions.every((q) => q && typeof q.id === 'string' && Array.isArray(q.options))
  );
}

function isSnapshot(value: unknown): value is Snapshot {
  const snapshot = value as Partial<Snapshot> | null;
  return typeof snapshot === 'object' && snapshot !== null && typeof snapshot.epoch === 'number' && isDoc(snapshot.doc);
}

export function isEditorDraft(value: unknown, quizId: string): value is EditorDraft {
  const draft = value as Partial<EditorDraft> | null;
  if (typeof draft !== 'object' || draft === null) return false;
  if (draft.v !== EDITOR_DRAFT_VERSION || draft.quizId !== quizId) return false;
  const history = draft.history;
  if (!history || !Array.isArray(history.past) || !Array.isArray(history.future)) return false;
  if (!isSnapshot(history.present) || !history.past.every(isSnapshot) || !history.future.every(isSnapshot)) return false;
  if (!Array.isArray(draft.rebases) || !draft.rebases.every((r) => r && isDoc(r.base) && isDoc(r.remote))) return false;
  return isDoc(draft.committed);
}

export interface EditorBoot {
  history: UndoHistory<Snapshot>;
  rebases: Rebase[];
  pending: PendingText | null;
}

/**
 * Starting state of an editor for a quiz that is stored as `stored`.
 *
 * Without a draft that is simply the stored quiz. With one, the history is
 * restored as it was. If the stored quiz is not a state this editor produced
 * (it equals neither the last known committed state nor any step of the
 * history), something else changed it while the editor was closed, and that
 * change is brought in as a rebase so reopening never undoes it.
 */
export function restoreEditor(stored: EditorDoc, draft: unknown, quizId: string): EditorBoot {
  if (!isEditorDraft(draft, quizId)) {
    return { history: { past: [], present: { doc: stored, epoch: 0 }, future: [] }, rebases: [], pending: null };
  }
  const { history, rebases } = draft;
  const ownState =
    docEqual(stored, draft.committed) ||
    [history.present, ...history.past, ...history.future].some((snapshot) => docEqual(stored, viewSnapshot(snapshot, rebases)));
  return {
    history,
    rebases: ownState ? rebases : [...rebases, { base: draft.committed, remote: stored }],
    pending: draft.pending ?? null,
  };
}

// ───────────────────────────── commit queue ─────────────────────────────

export type CommitStatus = 'saved' | 'saving' | 'error';

export interface CommitQueueOptions {
  /** The stored quiz as the editor first saw it. */
  committed: EditorDoc;
  /** Issues one `sync.quizzes.update`. Resolves when the change is durable on this device. */
  commit: (patch: QuizPatch) => Promise<void>;
  /** Reads the stored quiz (`null` when it no longer exists). Enables `reconcile`. */
  read?: () => Promise<EditorDoc | null>;
  /** Delay before a failed step is tried again. */
  retryDelayMs?: (attempt: number) => number;
}

export interface CommitQueueListener {
  onStatus?: (status: CommitStatus, error: unknown) => void;
  /** The last committed document changed (after a commit or a rebase). */
  onCommitted?: (committed: EditorDoc) => void;
  /** Background sync changed the stored quiz. Queued states were already rebased. */
  onRebase?: (rebase: Rebase) => void;
  /** The stored quiz no longer exists. */
  onMissing?: () => void;
}

type QueueItem = { kind: 'doc'; doc: EditorDoc } | { kind: 'reconcile' };

/**
 * Sends editor states to the store strictly one at a time, in the order they
 * were shown. Each state is diffed against the state committed just before
 * it, so the patches compose to exactly what the editor showed however fast
 * states arrive. A failed commit stays at the head of the queue and is
 * retried; nothing behind it can overtake it and nothing is dropped.
 */
export class CommitQueue {
  private items: QueueItem[] = [];
  private running = false;
  private last: EditorDoc;
  private committedDoc: EditorDoc;
  private failures = 0;
  private error: unknown = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private listener: CommitQueueListener = {};
  private idleWaiters: Array<() => void> = [];
  private readonly commit: CommitQueueOptions['commit'];
  private readonly read: CommitQueueOptions['read'];
  private readonly retryDelayMs: (attempt: number) => number;

  constructor(options: CommitQueueOptions) {
    this.committedDoc = options.committed;
    this.last = options.committed;
    this.commit = options.commit;
    this.read = options.read;
    this.retryDelayMs = options.retryDelayMs ?? ((attempt) => Math.min(500 * 2 ** (attempt - 1), 8000));
  }

  /** The document the store is known to hold. */
  get committed(): EditorDoc {
    return this.committedDoc;
  }

  get status(): CommitStatus {
    if (this.error !== null) return 'error';
    // Checking the store for remote changes is not "saving".
    return this.items.some((item) => item.kind === 'doc') ? 'saving' : 'saved';
  }

  get lastError(): unknown {
    return this.error;
  }

  get size(): number {
    return this.items.length;
  }

  listen(listener: CommitQueueListener): void {
    this.listener = listener;
  }

  /** Queue a state the editor is showing. Equal consecutive states are queued once. */
  enqueue(doc: EditorDoc): void {
    if (docEqual(doc, this.last)) return;
    this.last = doc;
    this.items.push({ kind: 'doc', doc });
    this.kick();
  }

  /** Check, in queue order, whether the stored quiz was changed by something other than this editor. */
  reconcile(): void {
    if (!this.read) return;
    const tail = this.items[this.items.length - 1];
    if (tail && tail.kind === 'reconcile' && !(this.running && this.items.length === 1)) return;
    this.items.push({ kind: 'reconcile' });
    this.kick();
  }

  /** Resolves when everything queued so far has been committed. */
  whenIdle(): Promise<void> {
    if (this.items.length === 0 && !this.running) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Try the failed step again now instead of waiting for the timer. */
  retryNow(): void {
    this.kick();
  }

  /** Stop retry timers (unmount). Work already queued still runs when kicked. */
  stopTimers(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private kick(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.running) void this.run();
    else this.emitStatus();
  }

  private emitStatus(): void {
    this.listener.onStatus?.(this.status, this.error);
  }

  private async run(): Promise<void> {
    this.running = true;
    this.emitStatus();
    while (this.items.length > 0) {
      const item = this.items[0];
      try {
        if (item.kind === 'doc') await this.commitDoc(item.doc);
        else await this.reconcileNow();
      } catch (error) {
        this.error = error ?? new Error('Commit failed');
        this.failures += 1;
        this.running = false;
        this.emitStatus();
        const delay = this.retryDelayMs(this.failures);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (!this.running) void this.run();
        }, delay);
        return;
      }
      // A rebase replaces entries in place, so the head is still this step.
      this.items.shift();
      this.failures = 0;
      this.error = null;
    }
    this.running = false;
    this.emitStatus();
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  private async commitDoc(queued: EditorDoc): Promise<void> {
    // Look at the store right before writing to it. A patch computed against
    // a stale idea of the store would carry `questions` as an array that
    // silently drops whatever another device has just added. A quiz that
    // was deleted meanwhile has nothing to write to: retrying would never end.
    if (!(await this.reconcileNow())) return;
    const head = this.items[0];
    const doc = head && head.kind === 'doc' ? head.doc : queued;
    const patch = diffDoc(this.committedDoc, doc);
    if (!isEmptyPatch(patch)) await this.commit(patch);
    this.committedDoc = doc;
    this.listener.onCommitted?.(doc);
  }

  /** False when the quiz no longer exists. */
  private async reconcileNow(): Promise<boolean> {
    if (!this.read) return true;
    const stored = await this.read();
    if (stored === null) {
      this.listener.onMissing?.();
      return false;
    }
    if (docEqual(stored, this.committedDoc)) return true;
    const rebase: Rebase = { base: this.committedDoc, remote: stored };
    this.committedDoc = stored;
    // States still waiting were made before the remote change was known.
    // Rebasing them keeps their patches from undoing it.
    this.items = this.items.map((item) => (item.kind === 'doc' ? { kind: 'doc', doc: merge3(rebase.base, rebase.remote, item.doc) } : item));
    this.last = merge3(rebase.base, rebase.remote, this.last);
    this.listener.onCommitted?.(stored);
    this.listener.onRebase?.(rebase);
    return true;
  }
}
