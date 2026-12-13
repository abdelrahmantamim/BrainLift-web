/**
 * Pure helpers that turn a `SyncConflict` into what the comparison view
 * shows. Kept free of React so the diffing can be tested directly.
 */
import type { ConflictCopy, HistoryEntry, QuizQuestion, SyncConflict } from '@/sync/contract';

type Entity = SyncConflict['entity'];

interface FieldDefinition {
  key: string;
  label: string;
  /** Shown even when every copy agrees, so each copy is recognisable on its own. */
  always: boolean;
}

const FIELDS: Record<Entity, FieldDefinition[]> = {
  card: [
    { key: 'question', label: 'Question', always: true },
    { key: 'answer', label: 'Answer', always: true },
    { key: 'citation', label: 'Source', always: false },
  ],
  deck: [
    { key: 'name', label: 'Name', always: true },
    { key: 'category', label: 'Category', always: true },
    { key: 'tags', label: 'Tags', always: false },
  ],
  quiz: [
    { key: 'title', label: 'Title', always: true },
    { key: 'description', label: 'Description', always: true },
    { key: 'category', label: 'Category', always: false },
    { key: 'difficulty', label: 'Difficulty', always: false },
    { key: 'tags', label: 'Tags', always: false },
  ],
};

const ENTITY_NOUN: Record<Entity, string> = { card: 'card', deck: 'deck', quiz: 'quiz' };

export function entityNoun(entity: Entity): string {
  return ENTITY_NOUN[entity] ?? 'item';
}

/** Text form of a field value; null, undefined and '' are all "empty". */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((item) => displayValue(item)).filter(Boolean).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function comparable(key: string, value: unknown): string {
  // Tags are a set: the same tags in another order are not a difference.
  if (key === 'tags' && Array.isArray(value)) return [...value].map(String).sort().join('\u0000');
  return displayValue(value);
}

export interface FieldView {
  key: string;
  label: string;
  value: string;
  /** This copy's value is not the same in every copy. */
  differs: boolean;
}

/**
 * The fields to show for one copy. `differs` is relative to the current copy
 * for candidates, and "some candidate disagrees" for the current copy itself.
 */
export function fieldViews(conflict: SyncConflict, copy: ConflictCopy): FieldView[] {
  const current = conflict.copies[0];
  const others = conflict.copies.filter((candidate) => candidate !== current);
  const isCurrent = copy === current;

  return (FIELDS[conflict.entity] ?? [])
    .map((field) => {
      const own = comparable(field.key, copy.data?.[field.key]);
      const differs = isCurrent
        ? others.some((other) => comparable(field.key, other.data?.[field.key]) !== own)
        : comparable(field.key, current?.data?.[field.key]) !== own;
      const differsAnywhere = conflict.copies.some(
        (candidate) => comparable(field.key, candidate.data?.[field.key]) !== comparable(field.key, current?.data?.[field.key]),
      );
      return { definition: field, view: { key: field.key, label: field.label, value: displayValue(copy.data?.[field.key]), differs }, differsAnywhere };
    })
    .filter(({ definition, differsAnywhere }) => definition.always || differsAnywhere || conflict.fields.includes(definition.key))
    .map(({ view }) => view);
}

// ───────────────────────────── quiz questions ─────────────────────────────

export type QuestionStatus = 'same' | 'added' | 'changed' | 'removed' | 'differs';

export interface QuestionRow {
  key: string;
  /** 1-based position in this copy; null for a question this copy removed. */
  number: number | null;
  status: QuestionStatus;
  question: QuizQuestion;
}

export function questionsOf(copy: ConflictCopy | undefined): QuizQuestion[] {
  const questions = copy?.data?.questions;
  return Array.isArray(questions) ? (questions as QuizQuestion[]) : [];
}

function questionKey(question: QuizQuestion, index: number): string {
  // Every synced question has an id; fall back to position for a copy that predates that.
  return question?.id ? String(question.id) : `#${index}`;
}

function sameQuestion(a: QuizQuestion, b: QuizQuestion): boolean {
  return (
    displayValue(a.question) === displayValue(b.question) &&
    a.correctAnswer === b.correctAnswer &&
    displayValue(a.explanation) === displayValue(b.explanation) &&
    (a.options ?? []).length === (b.options ?? []).length &&
    (a.options ?? []).every((option, index) => option === (b.options ?? [])[index])
  );
}

/**
 * Question-by-question view of one copy of a quiz.
 *
 * A candidate is described relative to the current copy: questions it adds,
 * changes, or removes (removed ones are listed last, so the student can see
 * what picking this copy would drop). The current copy marks the questions
 * that at least one candidate would change or remove.
 */
export function questionRows(conflict: SyncConflict, copy: ConflictCopy): QuestionRow[] {
  const current = conflict.copies[0];
  const currentQuestions = questionsOf(current);
  const currentByKey = new Map(currentQuestions.map((question, index) => [questionKey(question, index), question]));

  if (copy === current) {
    const candidates = conflict.copies.slice(1).filter((candidate) => !candidate.deleted);
    return currentQuestions.map((question, index) => {
      const key = questionKey(question, index);
      const disputed = candidates.some((candidate) => {
        const match = questionsOf(candidate).find((other, otherIndex) => questionKey(other, otherIndex) === key);
        return !match || !sameQuestion(match, question);
      });
      return { key, number: index + 1, status: disputed ? 'differs' : 'same', question };
    });
  }

  const own = questionsOf(copy);
  const ownKeys = new Set(own.map((question, index) => questionKey(question, index)));
  const rows: QuestionRow[] = own.map((question, index) => {
    const key = questionKey(question, index);
    const match = currentByKey.get(key);
    const status: QuestionStatus = !match ? 'added' : sameQuestion(match, question) ? 'same' : 'changed';
    return { key, number: index + 1, status, question };
  });
  currentQuestions.forEach((question, index) => {
    const key = questionKey(question, index);
    if (!ownKeys.has(key)) rows.push({ key: `removed:${key}`, number: null, status: 'removed', question });
  });
  return rows;
}

/** True when a candidate holds the same questions as the current copy but in another order. */
export function questionOrderDiffers(conflict: SyncConflict, copy: ConflictCopy): boolean {
  const current = conflict.copies[0];
  if (copy === current) return false;
  const ownKeys = questionsOf(copy).map(questionKey);
  const currentKeys = questionsOf(current).map(questionKey);
  const shared = new Set(ownKeys.filter((key) => currentKeys.includes(key)));
  const a = ownKeys.filter((key) => shared.has(key));
  const b = currentKeys.filter((key) => shared.has(key));
  return a.some((key, index) => key !== b[index]);
}

export const QUESTION_STATUS_LABEL: Record<QuestionStatus, string> = {
  same: '',
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
  differs: 'Differs in another copy',
};

// ───────────────────────────── wording ─────────────────────────────

function snippet(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function titleFrom(entity: Entity, data: Record<string, unknown> | undefined): string {
  const raw = entity === 'card' ? data?.question : entity === 'deck' ? data?.name : data?.title;
  return snippet(displayValue(raw));
}

/** "Card: What is osmosis?" — what the item is, from the first copy that still has content. */
export function conflictTitle(conflict: SyncConflict): string {
  const noun = entityNoun(conflict.entity);
  const label = noun.charAt(0).toUpperCase() + noun.slice(1);
  for (const copy of conflict.copies) {
    const title = titleFrom(conflict.entity, copy.data);
    if (title) return `${label}: ${title}`;
  }
  return label;
}

export function historyTitle(entry: HistoryEntry): string {
  const noun = entityNoun(entry.entity);
  const label = noun.charAt(0).toUpperCase() + noun.slice(1);
  const title = titleFrom(entry.entity, entry.data);
  return title ? `${label}: ${title}` : label;
}

export function reasonSentence(conflict: SyncConflict): string {
  const noun = entityNoun(conflict.entity);
  switch (conflict.reason) {
    case 'edit_delete':
    case 'delete_edit':
      return `This ${noun} was deleted on one device and changed on another.`;
    case 'parent_deleted':
      return 'This deck was deleted on one device while its cards were being changed on another. It was brought back so nothing is lost.';
    case 'create_collision':
      return `Two devices saved this ${noun} with different content.`;
    case 'edit_edit':
    default:
      return `This ${noun} was changed on more than one device.`;
  }
}

/** One calm sentence for the banner. */
export function bannerSentence(conflicts: SyncConflict[]): string {
  if (conflicts.length === 1) {
    return `Two devices changed the same ${entityNoun(conflicts[0].entity)}. Nothing was lost — choose which to keep.`;
  }
  return 'Some items were changed on more than one device. Nothing was lost — choose which to keep.';
}

/** "Current version", "Chrome on Windows", "Deleted on Chrome on Windows". */
export function copyHeading(copy: ConflictCopy): string {
  const label = copy.label?.trim() || (copy.id === 'current' ? 'Current version' : 'Another device');
  if (!copy.deleted) return label;
  return copy.id === 'current' ? `${label} (deleted)` : `Deleted on ${label}`;
}

export const HISTORY_REASON_LABEL: Record<HistoryEntry['reason'], string> = {
  conflict_unchosen: 'Not chosen in a review',
  conflict_replaced: 'Replaced by a newer copy from the same device',
  deleted: 'Deleted',
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago", then a date. Empty for an unreadable time. */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  // A device clock that is ahead must not produce "in 3 minutes".
  const elapsed = Math.max(0, now - then);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return plural(Math.floor(elapsed / MINUTE), 'minute');
  if (elapsed < DAY) return plural(Math.floor(elapsed / HOUR), 'hour');
  if (elapsed < 30 * DAY) return plural(Math.floor(elapsed / DAY), 'day');
  return new Date(then).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
