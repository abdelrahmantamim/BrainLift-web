/**
 * Pure rules of the local view: how one queued operation changes what the
 * screens show, and how stored records are turned into the contract's
 * `Deck` / `Card` / `Quiz` / `SyncConflict` shapes (with every derived field
 * computed here, never stored).
 */
import type { Card, Deck, Quiz, QuizQuestion, SyncConflict } from './contract';
import type { Copy, Data, EntityKind, EntityRecord, OutboxEntry, WireConflict } from './types';

export function entityKey(entity: EntityKind, id: string): string {
  return `${entity}:${id}`;
}

export const SCHEDULE_FIELDS = ['easeFactor', 'interval', 'repetitions', 'nextDue', 'lastReviewed'] as const;

/**
 * Fields a `put` never overwrites on an item that already exists (live or
 * deleted): the server keeps its own values for them, so the local view does
 * the same. This is what makes undo-of-delete keep the review schedule.
 */
const KEPT_ON_PUT: Record<EntityKind, readonly string[]> = {
  deck: ['createdAt', 'lastReviewed', 'fileId', 'fileName'],
  card: ['deckId', 'createdAt', ...SCHEDULE_FIELDS],
  quiz: ['createdAt', 'sourceType', 'stats'],
};

/** The fields that make up "a copy" in a conflict; choosing a copy sets exactly these (same list as the server's). */
export const COPY_FIELDS: Record<EntityKind, readonly string[]> = {
  deck: ['name', 'category'],
  card: ['question', 'answer', 'citation'],
  quiz: ['title', 'description', 'questions', 'category', 'difficulty'],
};

/** What a delete op reports as `base` (spec §4.1). */
export const CONTENT_FIELDS: Record<EntityKind, readonly string[]> = {
  deck: ['name', 'category', 'tags'],
  card: ['question', 'answer', 'citation'],
  quiz: ['title', 'description', 'questions', 'tags', 'category', 'difficulty'],
};

export function pick(data: Data, fields: readonly string[]): Data {
  const out: Data = {};
  for (const field of fields) out[field] = data[field] === undefined ? null : data[field];
  return out;
}

function time(value: unknown): number {
  if (typeof value !== 'string') return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function later(a: unknown, b: string): string {
  return time(a) > time(b) ? (a as string) : b;
}

function overlay(entity: EntityKind, previous: Data, incoming: Data): Data {
  const next: Data = { ...previous };
  const kept = KEPT_ON_PUT[entity];
  for (const [field, value] of Object.entries(incoming)) {
    if (kept.includes(field) && previous[field] !== undefined) continue;
    next[field] = value;
  }
  return next;
}

/**
 * Applies one outbox entry to `locals`, touching only keys that are present
 * in the map (a `null` value means "known not to exist"). Used both when the
 * student makes the change and when the local view is rebuilt after a pull,
 * so both always agree.
 */
export function applyEntry(entry: OutboxEntry, locals: Map<string, Copy | null>): void {
  const op = entry.op;
  switch (op.kind) {
    case 'put': {
      const key = entityKey(op.entity, op.id);
      if (!locals.has(key)) return;
      const previous = locals.get(key) ?? null;
      const patch = op.patch ?? {};
      locals.set(key, { deleted: false, data: previous ? overlay(op.entity, previous.data, patch) : { ...patch } });
      return;
    }
    case 'patch': {
      const key = entityKey(op.entity, op.id);
      const previous = locals.get(key);
      // An edit to something that is gone stays gone here; the server turns it into a conflict.
      if (!previous || previous.deleted) return;
      locals.set(key, { deleted: false, data: { ...previous.data, ...(op.patch ?? {}) } });
      return;
    }
    case 'delete': {
      remove(op.entity, op.id, locals);
      return;
    }
    case 'review': {
      const key = entityKey('card', op.id);
      const previous = locals.get(key);
      if (!previous || previous.deleted) return;
      // Same rule as the server: only a review later than the last one sets the schedule.
      if (!(time(op.at) > time(previous.data.lastReviewed))) return;
      locals.set(key, { deleted: false, data: { ...previous.data, ...op.schedule, lastReviewed: op.at } });
      const deckKey = typeof previous.data.deckId === 'string' ? entityKey('deck', previous.data.deckId) : null;
      const deck = deckKey ? locals.get(deckKey) : null;
      if (deckKey && deck && !deck.deleted && time(op.at) > time(deck.data.lastReviewed)) {
        locals.set(deckKey, { deleted: false, data: { ...deck.data, lastReviewed: op.at } });
      }
      return;
    }
    case 'flashcard_session': {
      const key = entityKey('deck', op.deckId);
      const previous = locals.get(key);
      if (!previous || previous.deleted) return;
      locals.set(key, { deleted: false, data: { ...previous.data, lastReviewed: later(previous.data.lastReviewed, op.endTime) } });
      return;
    }
    case 'quiz_attempt': {
      const key = entityKey('quiz', op.quizId);
      const previous = locals.get(key);
      if (!previous || previous.deleted) return;
      const stats = normalizeStats(previous.data.stats);
      locals.set(key, {
        deleted: false,
        data: {
          ...previous.data,
          stats: {
            attempts: stats.attempts + 1,
            bestScore: stats.bestScore === null ? op.score : Math.max(stats.bestScore, op.score),
            lastAttempt: later(stats.lastAttempt, op.endTime),
          },
        },
      });
      return;
    }
    case 'resolve': {
      const hint = entry.hint;
      if (!hint || !locals.has(hint.key)) return;
      const previous = locals.get(hint.key) ?? null;
      const separator = hint.key.indexOf(':');
      const entity = hint.key.slice(0, separator) as EntityKind;
      if (hint.deleted) {
        remove(entity, hint.key.slice(separator + 1), locals);
        return;
      }
      if (!previous) return;
      const chosen: Data = {};
      for (const field of COPY_FIELDS[entity]) if (hint.data[field] !== undefined) chosen[field] = hint.data[field];
      locals.set(hint.key, { deleted: false, data: { ...previous.data, ...chosen } });
      return;
    }
  }
}

/** Marks an item deleted; a deck takes its cards with it, as on the server. */
function remove(entity: EntityKind, id: string, locals: Map<string, Copy | null>): void {
  const key = entityKey(entity, id);
  const previous = locals.get(key);
  if (previous && !previous.deleted) locals.set(key, { deleted: true, data: previous.data });
  if (entity !== 'deck') return;
  for (const [cardKey, card] of locals) {
    if (card && !card.deleted && cardKey.startsWith('card:') && card.data.deckId === id) {
      locals.set(cardKey, { deleted: true, data: card.data });
    }
  }
}

export function sameJson(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Recomputes `local = server copy + every outbox entry` for the given keys.
 * Returns the records that changed. Decks drag their cards along because a
 * queued deck delete also hides the deck's cards.
 */
export function rebuildLocals(
  entities: Map<string, EntityRecord>,
  outbox: OutboxEntry[],
  keys: Iterable<string>,
): EntityRecord[] {
  const dirty = new Set<string>(keys);
  const deckIds = new Set<string>();
  for (const key of dirty) if (key.startsWith('deck:')) deckIds.add(key.slice(5));
  if (deckIds.size > 0) {
    for (const record of entities.values()) {
      if (record.entity !== 'card') continue;
      const deckId = (record.local?.data.deckId ?? record.server?.data.deckId) as string | undefined;
      if (deckId && deckIds.has(deckId)) dirty.add(record.key);
    }
  }

  const locals = new Map<string, Copy | null>();
  for (const key of dirty) {
    const server = entities.get(key)?.server;
    locals.set(key, server ? { deleted: server.deleted, data: server.data } : null);
  }
  for (const entry of outbox) applyEntry(entry, locals);

  const changed: EntityRecord[] = [];
  for (const [key, local] of locals) {
    const record = entities.get(key);
    if (!record) {
      if (!local) continue;
      const separator = key.indexOf(':');
      changed.push({ key, entity: key.slice(0, separator) as EntityKind, id: key.slice(separator + 1), server: null, local });
      continue;
    }
    if (sameJson(record.local, local)) continue;
    changed.push({ ...record, local });
  }
  return changed;
}

// ───────────────────────────── views ─────────────────────────────

const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const strOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const num = (value: unknown, fallback: number): number => {
  const parsed = typeof value === 'string' && value !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : fallback;
};
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

export function normalizeStats(value: unknown): Quiz['stats'] {
  const stats = (value && typeof value === 'object' ? value : {}) as Data;
  const best = stats.bestScore;
  return {
    attempts: num(stats.attempts, 0),
    bestScore: best === null || best === undefined ? null : num(best, 0),
    lastAttempt: strOrNull(stats.lastAttempt),
  };
}

function normalizeQuestions(value: unknown): QuizQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw, index) => {
    const question = (raw && typeof raw === 'object' ? raw : {}) as Data;
    const normalized: QuizQuestion = {
      // The server gives every question an id (its 1-based place when it has none); this only covers a copy that has not been through it yet.
      id: typeof question.id === 'number' ? String(question.id) : str(question.id) || String(index + 1),
      question: str(question.question),
      options: strings(question.options),
      correctAnswer: num(question.correctAnswer, 0),
    };
    if (typeof question.explanation === 'string') normalized.explanation = question.explanation;
    return normalized;
  });
}

/**
 * A quiz is saved as its whole question list. A question the student did not
 * change goes back exactly as this device holds it — an empty explanation, a
 * field this app does not show — so the server sees it as untouched and
 * another device's edit to that question still merges (docs/OFFLINE_SYNC.md §5.1).
 */
export function keepUntouchedQuestions(stored: unknown, next: QuizQuestion[]): unknown[] {
  if (!Array.isArray(stored)) return next;
  const held = new Map(normalizeQuestions(stored).map((question, index) => [question.id, { raw: stored[index] as unknown, question }]));
  return next.map((question) => {
    const before = held.get(question.id);
    const untouched =
      before !== undefined &&
      before.question.question === question.question &&
      before.question.correctAnswer === question.correctAnswer &&
      (before.question.explanation ?? '') === (question.explanation ?? '') &&
      sameJson(before.question.options, question.options);
    return untouched ? before.raw : question;
  });
}

export interface ViewContext {
  entities: Map<string, EntityRecord>;
  /** Keys with a change the server has not confirmed. */
  pending: Set<string>;
  /** Visible conflicts by entity key. */
  conflictByKey: Map<string, WireConflict>;
  now: number;
}

function isLive(record: EntityRecord | undefined): record is EntityRecord & { local: Copy } {
  return !!record && !!record.local && !record.local.deleted;
}

export function toCard(record: EntityRecord & { local: Copy }, context: ViewContext): Card {
  const data = record.local.data;
  return {
    id: record.id,
    deckId: str(data.deckId),
    question: str(data.question),
    answer: str(data.answer),
    citation: strOrNull(data.citation),
    position: num(data.position, 0),
    easeFactor: num(data.easeFactor, 2.5),
    interval: num(data.interval, 0),
    repetitions: num(data.repetitions, 0),
    nextDue: strOrNull(data.nextDue),
    lastReviewed: strOrNull(data.lastReviewed),
    createdAt: str(data.createdAt),
    pending: context.pending.has(record.key),
    conflictId: context.conflictByKey.get(record.key)?.id ?? null,
  };
}

function compareCards(a: Card, b: Card): number {
  return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

export function cardsOfDeck(deckId: string, context: ViewContext): Card[] {
  const cards: Card[] = [];
  for (const record of context.entities.values()) {
    if (record.entity === 'card' && isLive(record) && record.local.data.deckId === deckId) cards.push(toCard(record, context));
  }
  return cards.sort(compareCards);
}

interface DeckTotals {
  cardCount: number;
  dueCount: number;
  pending: boolean;
  conflictCount: number;
}

function deckTotals(context: ViewContext): Map<string, DeckTotals> {
  const totals = new Map<string, DeckTotals>();
  const of = (deckId: string): DeckTotals => {
    let entry = totals.get(deckId);
    if (!entry) {
      entry = { cardCount: 0, dueCount: 0, pending: false, conflictCount: 0 };
      totals.set(deckId, entry);
    }
    return entry;
  };
  for (const record of context.entities.values()) {
    if (record.entity !== 'card') continue;
    const deckId = (record.local?.data.deckId ?? record.server?.data.deckId) as string | undefined;
    if (!deckId) continue;
    const entry = of(deckId);
    // A queued card delete is still an unconfirmed change to the deck.
    if (context.pending.has(record.key)) entry.pending = true;
    if (context.conflictByKey.has(record.key)) entry.conflictCount += 1;
    if (!isLive(record)) continue;
    entry.cardCount += 1;
    const nextDue = record.local.data.nextDue;
    if (typeof nextDue !== 'string' || nextDue === '' || !(Date.parse(nextDue) > context.now)) entry.dueCount += 1;
  }
  return totals;
}

function toDeck(record: EntityRecord & { local: Copy }, totals: DeckTotals | undefined, context: ViewContext): Deck {
  const data = record.local.data;
  return {
    id: record.id,
    name: str(data.name),
    category: strOrNull(data.category),
    tags: strings(data.tags),
    language: strOrNull(data.language),
    fileId: strOrNull(data.fileId),
    fileName: strOrNull(data.fileName),
    createdAt: str(data.createdAt),
    lastReviewed: strOrNull(data.lastReviewed),
    cardCount: totals?.cardCount ?? 0,
    dueCount: totals?.dueCount ?? 0,
    pending: context.pending.has(record.key) || !!totals?.pending,
    conflictCount: (context.conflictByKey.has(record.key) ? 1 : 0) + (totals?.conflictCount ?? 0),
  };
}

const newestFirst = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): number =>
  b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);

export function allDecks(context: ViewContext): Deck[] {
  const totals = deckTotals(context);
  const decks: Deck[] = [];
  for (const record of context.entities.values()) {
    if (record.entity === 'deck' && isLive(record)) decks.push(toDeck(record, totals.get(record.id), context));
  }
  return decks.sort(newestFirst);
}

export function toQuiz(record: EntityRecord & { local: Copy }, context: ViewContext): Quiz {
  const data = record.local.data;
  const difficulty = data.difficulty;
  return {
    id: record.id,
    title: str(data.title),
    description: strOrNull(data.description),
    questions: normalizeQuestions(data.questions),
    tags: strings(data.tags),
    category: strOrNull(data.category),
    difficulty: difficulty === 'easy' || difficulty === 'medium' || difficulty === 'hard' ? difficulty : null,
    sourceType: strOrNull(data.sourceType),
    createdAt: str(data.createdAt),
    stats: normalizeStats(data.stats),
    pending: context.pending.has(record.key),
    conflictId: context.conflictByKey.get(record.key)?.id ?? null,
  };
}

export function allQuizzes(context: ViewContext): Quiz[] {
  const quizzes: Quiz[] = [];
  for (const record of context.entities.values()) {
    if (record.entity === 'quiz' && isLive(record)) quizzes.push(toQuiz(record, context));
  }
  return quizzes.sort(newestFirst);
}

export function liveRecord(entities: Map<string, EntityRecord>, key: string): (EntityRecord & { local: Copy }) | null {
  const record = entities.get(key);
  return isLive(record) ? record : null;
}

const REASONS: ReadonlyArray<SyncConflict['reason']> = ['edit_edit', 'edit_delete', 'delete_edit', 'parent_deleted', 'create_collision'];

export function toSyncConflict(conflict: WireConflict, deviceId: string): SyncConflict {
  const label = (copy: { deviceId?: string | null; deviceLabel?: string | null }): string =>
    copy.deviceId && copy.deviceId === deviceId ? 'This device' : copy.deviceLabel || 'Another device';
  return {
    id: conflict.id,
    entity: conflict.entity,
    entityId: conflict.entityId,
    deckId: conflict.entity === 'card' ? conflict.deckId ?? null : null,
    section: conflict.entity === 'quiz' ? 'quizzes' : 'flashcards',
    reason: REASONS.includes(conflict.reason as SyncConflict['reason']) ? (conflict.reason as SyncConflict['reason']) : 'edit_edit',
    fields: Array.isArray(conflict.fields) ? conflict.fields : [],
    copies: [
      { id: 'current', label: 'Current version', at: conflict.current.at, deleted: !!conflict.current.deleted, data: conflict.current.data ?? {} },
      ...conflict.candidates.map((candidate) => ({
        id: candidate.id,
        label: label(candidate),
        at: candidate.at,
        deleted: !!candidate.deleted,
        data: candidate.data ?? {},
      })),
    ],
    createdAt: conflict.createdAt,
  };
}
