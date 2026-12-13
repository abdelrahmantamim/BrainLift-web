/**
 * Merge core for offline sync (docs/OFFLINE_SYNC.md §5 and §6).
 *
 * Everything in this file is a pure function of its arguments: no database,
 * no clock, no randomness, no Node-only API. The server's PostgreSQL store,
 * the in-memory store and the browser test-suite all run exactly this code,
 * which is what lets the randomized simulator stand in for production.
 *
 * `decide(op, loaded, env)` takes one operation plus the current state of the
 * items it touches and returns the list of writes to perform and the result
 * to send back. A store only loads state and applies writes.
 */

export const ENTITIES = ['deck', 'card', 'quiz'];
export const OP_KINDS = ['put', 'patch', 'delete', 'review', 'flashcard_session', 'quiz_attempt', 'resolve'];
export const EVENT_KINDS = ['flashcard_session', 'quiz_attempt'];

/** Field → merge class, per entity (§5). Fields not listed are ignored. */
export const FIELD_CLASSES = {
  deck: {
    name: 'content',
    category: 'content',
    tags: 'set',
    language: 'order',
    fileId: 'fixed',
    fileName: 'fixed',
    createdAt: 'fixed',
    lastReviewed: 'schedule',
  },
  card: {
    deckId: 'fixed',
    question: 'content',
    answer: 'content',
    citation: 'content',
    position: 'order',
    easeFactor: 'schedule',
    interval: 'schedule',
    repetitions: 'schedule',
    nextDue: 'schedule',
    lastReviewed: 'schedule',
    createdAt: 'fixed',
  },
  quiz: {
    title: 'content',
    description: 'content',
    questions: 'list',
    tags: 'set',
    category: 'content',
    difficulty: 'content',
    sourceType: 'fixed',
    createdAt: 'fixed',
  },
};

/** The fields that make up "a copy" of an item when copies are compared (content + list). */
export const COPY_FIELDS = Object.fromEntries(
  ENTITIES.map((entity) => [
    entity,
    Object.keys(FIELD_CLASSES[entity]).filter((field) => ['content', 'list'].includes(FIELD_CLASSES[entity][field])),
  ]),
);

const TIMESTAMP_FIELDS = new Set(['createdAt', 'lastReviewed', 'nextDue']);
const QUIZ_DIFFICULTIES = ['easy', 'medium', 'hard'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_TEXT = 100_000;
const MAX_SHORT_TEXT = 500;
const MAX_TAGS = 100;
const MAX_QUESTIONS = 500;
const MAX_OPTIONS = 50;
const MAX_SESSION_CARDS = 2000;

export const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);
export const sectionOf = (entity) => (entity === 'quiz' ? 'quizzes' : 'flashcards');

// ───────────────────────────── values ─────────────────────────────

export function clone(value) {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (value[key] !== undefined) out[key] = clone(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Structural equality used by every merge rule: `null`, `undefined` and a
 * missing key are the same value; object key order is irrelevant; array order
 * matters; strings and numbers compare exactly.
 */
export function deepEqual(a, b) {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== 'object') return false;
  const arrayA = Array.isArray(a);
  if (arrayA !== Array.isArray(b)) return false;
  if (arrayA) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function cyrb128(text) {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < text.length; i += 1) {
    const k = text.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

/**
 * A UUID-shaped id derived from its inputs. Ids of conflicts, candidates,
 * history entries and "keep all" copies are derived from the id of the
 * operation that creates them, so replaying an operation can never create a
 * second one and every store produces the same ids.
 */
export function deriveId(...parts) {
  const hex = cyrb128(parts.join('\u001f')).map((n) => n.toString(16).padStart(8, '0')).join('');
  const variant = '89ab'[parseInt(hex[16], 16) & 3];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isIso(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function toIso(value) {
  return new Date(value).toISOString();
}

function isLater(a, b) {
  if (b === null || b === undefined) return true;
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (!Number.isFinite(right)) return true;
  return left > right;
}

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const tag of tags) {
    if (typeof tag === 'string' && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/**
 * Give every question a stable string id. Explicit ids are kept (numbers
 * become strings); a question without one — or repeating an id already used
 * in the quiz — gets its 1-based position, which is the id the older REST
 * endpoints assume for such questions.
 */
export function normalizeQuestions(list) {
  if (!Array.isArray(list)) return [];
  const used = new Set();
  const out = list.map((question) => (
    question && typeof question === 'object' && !Array.isArray(question)
      ? clone(question)
      : { question: question === null || question === undefined ? '' : String(question) }
  ));
  for (const question of out) {
    const explicit = question.id === undefined || question.id === null || question.id === '' ? null : String(question.id);
    if (explicit !== null && !used.has(explicit)) {
      question.id = explicit;
      used.add(explicit);
    } else {
      question.id = null;
    }
  }
  out.forEach((question, index) => {
    if (question.id !== null) return;
    let candidate = String(index + 1);
    for (let n = 2; used.has(candidate); n += 1) candidate = `${index + 1}-${n}`;
    question.id = candidate;
    used.add(candidate);
  });
  return out;
}

/** An entity's data with exactly the synced fields, each present (`null` when unset). */
export function normalizeData(entity, raw) {
  const source = raw || {};
  const out = {};
  for (const field of Object.keys(FIELD_CLASSES[entity])) {
    out[field] = source[field] === undefined ? null : clone(source[field]);
  }
  if (entity !== 'card') out.tags = normalizeTags(out.tags);
  if (entity === 'quiz') out.questions = normalizeQuestions(out.questions);
  return out;
}

/** The content/list fields of an item — what conflict copies hold and compare. */
export function contentOf(entity, data) {
  const source = data || {};
  const out = {};
  for (const field of COPY_FIELDS[entity]) {
    const value = source[field] === undefined ? null : clone(source[field]);
    out[field] = FIELD_CLASSES[entity][field] === 'list' ? normalizeQuestions(value) : value;
  }
  return out;
}

function sameContent(entity, a, b) {
  return COPY_FIELDS[entity].every((field) => deepEqual(a?.[field], b?.[field]));
}

// ───────────────────────────── field merges ─────────────────────────────

/**
 * Three-way merge of a tag set. With no `base` nothing can be told apart from
 * "never had it", so the two sets are united and nothing is removed.
 */
export function mergeTags(current, incoming, base) {
  const cur = normalizeTags(current);
  const next = normalizeTags(incoming);
  if (!Array.isArray(base)) {
    return [...cur, ...next.filter((tag) => !cur.includes(tag))];
  }
  const seen = normalizeTags(base);
  const removed = seen.filter((tag) => !next.includes(tag));
  const added = next.filter((tag) => !seen.includes(tag));
  const result = cur.filter((tag) => !removed.includes(tag));
  for (const tag of added) {
    if (!result.includes(tag)) result.push(tag);
  }
  // Nothing of anybody else's to keep: the tags are exactly the ones the
  // device sent, so they are stored in the order it sent them. (Undoing the
  // removal of a tag puts it back where it was, not at the end.)
  if (result.length === next.length && next.every((tag) => result.includes(tag))) return next;
  return result;
}

/**
 * Three-way merge of a quiz's question list, per question id (§5.1).
 * Returns `{ conflict, value }`; on conflict `value` is the unchanged current list.
 */
export function mergeQuestions(currentList, incomingList, baseList) {
  const cur = normalizeQuestions(currentList);
  const next = normalizeQuestions(incomingList);
  const hasBase = Array.isArray(baseList);
  const base = hasBase ? normalizeQuestions(baseList) : [];
  const index = (list) => new Map(list.map((question) => [question.id, question]));
  const curById = index(cur);
  const nextById = index(next);
  const baseById = index(base);

  const result = new Map(cur.map((question) => [question.id, question]));
  let conflict = false;

  // Removed on the device.
  for (const seen of base) {
    if (nextById.has(seen.id)) continue;
    const live = curById.get(seen.id);
    if (!live) continue; // removed on both sides
    if (deepEqual(live, seen)) result.delete(seen.id);
    else conflict = true; // removed here, edited there
  }

  for (const incoming of next) {
    const seen = baseById.get(incoming.id);
    const live = curById.get(incoming.id);
    if (!seen) {
      // Added on the device (or there is no base to say otherwise).
      if (!live) result.set(incoming.id, incoming);
      else if (!deepEqual(live, incoming)) conflict = true;
      continue;
    }
    if (deepEqual(seen, incoming)) continue; // the device did not touch it
    if (!live) {
      conflict = true; // edited here, removed there
      continue;
    }
    if (deepEqual(live, incoming)) continue;
    if (deepEqual(live, seen)) result.set(incoming.id, incoming);
    else conflict = true; // edited differently on both sides
  }

  if (conflict) return { conflict: true, value: cur };

  // Order: the device's order wins when the device reordered; otherwise the
  // server's. Questions the winning order does not mention keep their place
  // after their previous neighbour.
  const common = base.filter((question) => nextById.has(question.id)).map((question) => question.id);
  const commonSet = new Set(common);
  const deviceOrder = next.filter((question) => commonSet.has(question.id)).map((question) => question.id);
  const deviceReordered = hasBase && !deepEqual(common, deviceOrder);
  const primary = deviceReordered ? next : cur;
  const secondary = deviceReordered ? cur : next;

  const ids = primary.filter((question) => result.has(question.id)).map((question) => question.id);
  const placed = new Set(ids);
  let previous = null;
  for (const question of secondary) {
    if (!result.has(question.id)) continue;
    if (!placed.has(question.id)) {
      ids.splice(previous === null ? 0 : ids.indexOf(previous) + 1, 0, question.id);
      placed.add(question.id);
    }
    previous = question.id;
  }
  return { conflict: false, value: ids.map((id) => result.get(id)) };
}

// ───────────────────────────── validation ─────────────────────────────

const invalid = (message) => ({ code: 'VALIDATION', message });
const isString = (value, max) => typeof value === 'string' && value.length <= max;
const isNullableString = (value, max) => value === null || isString(value, max);
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function validateTags(tags) {
  return Array.isArray(tags) && tags.length <= MAX_TAGS && tags.every((tag) => isString(tag, MAX_SHORT_TEXT));
}

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length > MAX_QUESTIONS) return 'questions must be a list';
  for (const question of questions) {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return 'each question must be an object';
    if (question.id !== undefined && question.id !== null && !isString(question.id, 200) && !isFiniteNumber(question.id)) {
      return 'question id must be a string';
    }
    if (!isString(question.question, MAX_TEXT)) return 'question text is required';
    if (!Array.isArray(question.options) || question.options.length > MAX_OPTIONS
      || !question.options.every((option) => isString(option, MAX_TEXT))) {
      return 'question options must be a list of strings';
    }
    if (!Number.isInteger(question.correctAnswer) || question.correctAnswer < 0) return 'correctAnswer must be an option index';
    if (question.explanation !== undefined && !isNullableString(question.explanation, MAX_TEXT)) return 'explanation must be text';
  }
  return null;
}

const FIELD_VALIDATORS = {
  deck: {
    name: (v) => isString(v, MAX_SHORT_TEXT),
    category: (v) => isNullableString(v, MAX_SHORT_TEXT),
    tags: validateTags,
    language: (v) => isNullableString(v, 50),
    fileId: (v) => v === null || isUuid(v),
    fileName: (v) => isNullableString(v, 1000),
    createdAt: (v) => v === null || isIso(v),
    lastReviewed: (v) => v === null || isIso(v),
  },
  card: {
    deckId: isUuid,
    question: (v) => isString(v, MAX_TEXT),
    answer: (v) => isString(v, MAX_TEXT),
    citation: (v) => isNullableString(v, MAX_TEXT),
    position: isFiniteNumber,
    easeFactor: isFiniteNumber,
    interval: isFiniteNumber,
    repetitions: isFiniteNumber,
    nextDue: (v) => v === null || isIso(v),
    lastReviewed: (v) => v === null || isIso(v),
    createdAt: (v) => v === null || isIso(v),
  },
  quiz: {
    title: (v) => isString(v, MAX_SHORT_TEXT),
    description: (v) => isNullableString(v, MAX_TEXT),
    questions: (v) => validateQuestions(v) === null,
    tags: validateTags,
    category: (v) => isNullableString(v, MAX_SHORT_TEXT),
    difficulty: (v) => v === null || QUIZ_DIFFICULTIES.includes(v),
    sourceType: (v) => isNullableString(v, 100),
    createdAt: (v) => v === null || isIso(v),
  },
};

const REQUIRED_ON_PUT = {
  deck: ['name'],
  card: ['deckId', 'question', 'answer'],
  quiz: ['title', 'questions'],
};

function validatePatchFields(entity, patch) {
  for (const [field, value] of Object.entries(patch)) {
    const check = FIELD_VALIDATORS[entity][field];
    if (!check || value === undefined) continue; // unknown fields are ignored, never applied
    if (!check(value)) {
      const detail = field === 'questions' ? validateQuestions(value) : null;
      return invalid(detail || `${field} is not valid`);
    }
  }
  return null;
}

/**
 * Structural validation of one operation. Returns `null` when it is valid,
 * otherwise `{ code: 'VALIDATION', message }` — a permanent failure the
 * device files under "needs attention".
 */
export function validateOp(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return invalid('operation must be an object');
  if (!isUuid(op.opId)) return invalid('opId must be a UUID');
  if (!OP_KINDS.includes(op.kind)) return invalid('unknown operation kind');
  if (op.at !== undefined && op.at !== null && !isIso(op.at)) return invalid('at must be an ISO date');

  switch (op.kind) {
    case 'put':
    case 'patch':
    case 'delete': {
      if (!ENTITIES.includes(op.entity)) return invalid('unknown entity');
      if (!isUuid(op.id)) return invalid('id must be a UUID');
      if (op.base !== undefined && op.base !== null && (typeof op.base !== 'object' || Array.isArray(op.base))) {
        return invalid('base must be an object');
      }
      if (op.kind === 'delete') return null;
      if (!op.patch || typeof op.patch !== 'object' || Array.isArray(op.patch)) return invalid('patch must be an object');
      if (op.kind === 'put') {
        for (const field of REQUIRED_ON_PUT[op.entity]) {
          if (op.patch[field] === undefined || op.patch[field] === null) return invalid(`${field} is required`);
        }
      }
      return validatePatchFields(op.entity, op.patch);
    }
    case 'review': {
      if (!isUuid(op.id)) return invalid('id must be a card UUID');
      if (!Number.isInteger(op.quality) || op.quality < 0 || op.quality > 5) return invalid('quality must be 0 to 5');
      if (!isIso(op.at)) return invalid('at (the review time) is required');
      const schedule = op.schedule;
      if (!schedule || typeof schedule !== 'object') return invalid('schedule is required');
      if (!isFiniteNumber(schedule.easeFactor) || !isFiniteNumber(schedule.interval) || !isFiniteNumber(schedule.repetitions)) {
        return invalid('schedule numbers are not valid');
      }
      if (schedule.nextDue !== null && schedule.nextDue !== undefined && !isIso(schedule.nextDue)) return invalid('schedule.nextDue must be an ISO date');
      return null;
    }
    case 'flashcard_session': {
      if (!isUuid(op.id)) return invalid('id must be a completion UUID');
      if (!isUuid(op.deckId)) return invalid('deckId must be a UUID');
      if (!Array.isArray(op.cardIds) || op.cardIds.length === 0 || op.cardIds.length > MAX_SESSION_CARDS
        || !op.cardIds.every((id) => typeof id === 'string')) {
        return invalid('cardIds must be a non-empty list');
      }
      if (!Number.isInteger(op.correctAnswers) || op.correctAnswers < 0 || op.correctAnswers > op.cardIds.length) {
        return invalid('correctAnswers is out of range');
      }
      if (!isIso(op.startTime) || !isIso(op.endTime) || Date.parse(op.endTime) < Date.parse(op.startTime)) {
        return invalid('startTime / endTime are not valid');
      }
      return null;
    }
    case 'quiz_attempt': {
      if (!isUuid(op.id)) return invalid('id must be an attempt UUID');
      if (!isUuid(op.quizId)) return invalid('quizId must be a UUID');
      if (!isFiniteNumber(op.score) || op.score < 0 || op.score > 100) return invalid('score must be between 0 and 100');
      if (!Number.isInteger(op.totalQuestions) || op.totalQuestions < 1 || op.totalQuestions > MAX_QUESTIONS) {
        return invalid('totalQuestions is out of range');
      }
      if (op.answers !== undefined && op.answers !== null && (!Array.isArray(op.answers) || op.answers.length > MAX_QUESTIONS)) {
        return invalid('answers must be a list');
      }
      if (op.timeSpent !== undefined && op.timeSpent !== null && (!isFiniteNumber(op.timeSpent) || op.timeSpent < 0)) {
        return invalid('timeSpent is not valid');
      }
      for (const field of ['startTime', 'endTime']) {
        if (op[field] !== undefined && op[field] !== null && !isIso(op[field])) return invalid(`${field} must be an ISO date`);
      }
      if (op.startTime && op.endTime && Date.parse(op.endTime) < Date.parse(op.startTime)) return invalid('endTime is before startTime');
      return null;
    }
    case 'resolve': {
      if (!isUuid(op.conflictId)) return invalid('conflictId must be a UUID');
      if (op.choice !== 'current' && op.choice !== 'all' && op.choice !== 'keep_all' && !isUuid(op.choice)) {
        return invalid('choice must be "current", "all" or a candidate id');
      }
      return null;
    }
    default:
      return invalid('unknown operation kind');
  }
}

// ───────────────────────────── conflicts ─────────────────────────────

/**
 * Bring a stored conflict up to date with the item as it is now.
 *
 * The stored `current.data` is the content the candidates were last compared
 * against. Where the item has changed since (through sync or through the
 * older REST endpoints), a candidate that had NOT diverged on that field
 * follows the item, so a candidate always reads "the current item plus this
 * device's conflicting fields" and choosing it can never undo an unrelated
 * later edit. Candidates that have become identical to the item are dropped.
 *
 * Mutates `row`. Returns true when the item's copy changed since last time.
 */
export function normalizeConflict(row, state) {
  const entity = row.entity;
  const deleted = !state || state.status !== 'live';
  const live = contentOf(entity, state && state.data);
  const snapshot = row.current.data || {};
  const changed = row.current.deleted !== deleted || !sameContent(entity, snapshot, live);

  for (const candidate of row.candidates) {
    if (candidate.deleted) {
      candidate.data = clone(live);
      continue;
    }
    for (const field of COPY_FIELDS[entity]) {
      if (deepEqual(candidate.data[field], snapshot[field]) && !deepEqual(snapshot[field], live[field])) {
        candidate.data[field] = clone(live[field]);
      }
    }
  }
  row.current.data = live;
  row.current.deleted = deleted;
  row.candidates = row.candidates.filter((candidate) => (
    candidate.deleted ? !deleted : deleted || !sameContent(entity, candidate.data, live)
  ));
  return changed;
}

function conflictFields(row) {
  return COPY_FIELDS[row.entity].filter((field) => row.candidates.some(
    (candidate) => !candidate.deleted && !deepEqual(candidate.data[field], row.current.data[field]),
  ));
}

/** The wire form of an (already normalized) open conflict. Every copy is a complete item. */
export function wireConflict(row, state) {
  const full = state && state.data ? clone(state.data) : {};
  return {
    id: row.id,
    entity: row.entity,
    entityId: row.entityId,
    deckId: row.deckId ?? null,
    reason: row.reason,
    fields: conflictFields(row),
    createdAt: row.createdAt,
    current: {
      deleted: row.current.deleted,
      data: { ...full, ...clone(row.current.data) },
      at: row.current.at,
      deviceId: row.current.deviceId ?? null,
      deviceLabel: row.current.deviceLabel ?? null,
    },
    candidates: row.candidates.map((candidate) => ({
      id: candidate.id,
      deviceId: candidate.deviceId ?? null,
      deviceLabel: candidate.deviceLabel ?? null,
      at: candidate.at,
      deleted: candidate.deleted,
      data: { ...full, ...clone(candidate.data) },
    })),
  };
}

/**
 * What a pull returns for a stored open conflict, or `null` when the conflict
 * has nothing left to decide (it is closed by the next operation on the item).
 */
export function viewConflict(storedRow, state) {
  if (!storedRow || storedRow.status !== 'open') return null;
  const row = clone(storedRow);
  normalizeConflict(row, state);
  if (row.candidates.length === 0) return null;
  return wireConflict(row, state);
}

// ───────────────────────────── decision plumbing ─────────────────────────────

const keyOf = (entity, id) => `${entity}:${id}`;
const MISSING = Object.freeze({ status: 'missing', data: null });

function createWork(op, loaded, env) {
  const work = { op, loaded, env, writes: [], state: new Map(), conflicts: new Map(), historyCount: 0 };
  const track = (entity, id, state) => {
    if (!state || !id) return;
    work.state.set(keyOf(entity, id), { ...state, data: state.data ? clone(state.data) : null });
  };
  const trackConflict = (stored) => {
    if (!stored) return;
    const row = clone(stored);
    const before = JSON.stringify(row);
    if (row.status === 'open') {
      const state = work.state.get(keyOf(row.entity, row.entityId)) || MISSING;
      if (normalizeConflict(row, state)) {
        // Changed by something that was not a sync operation of a known device.
        row.current.deviceId = null;
        row.current.deviceLabel = null;
        row.current.at = env.now;
      }
      closeIfEmpty(work, row);
    }
    work.conflicts.set(keyOf(row.entity, row.entityId), { row, before });
  };

  if (loaded.target) track(loaded.target.entity, loaded.target.id, loaded.target);
  if (loaded.deck) track('deck', loaded.deck.id, loaded.deck);
  for (const card of loaded.deckCards?.live || []) {
    if (!work.state.has(keyOf('card', card.id))) track('card', card.id, { status: 'live', data: card.data });
  }
  for (const card of loaded.deckCards?.trashedWithDeck || []) {
    if (!work.state.has(keyOf('card', card.id))) {
      track('card', card.id, { status: 'trash', data: card.data, trash: { withDeck: true } });
    }
  }
  trackConflict(loaded.conflict);
  trackConflict(loaded.deckConflict);
  return work;
}

function stateOf(work, entity, id) {
  return work.state.get(keyOf(entity, id)) || MISSING;
}

function closeIfEmpty(work, row) {
  if (row.status === 'open' && row.candidates.length === 0) {
    row.status = 'resolved';
    row.resolution = 'auto';
    row.resolvedAt = work.env.now;
  }
}

function insertEntity(work, entity, id, data) {
  work.writes.push({ type: 'insert', entity, id, data: clone(data) });
  work.state.set(keyOf(entity, id), { status: 'live', data: clone(data) });
}

function updateEntity(work, entity, id, set) {
  if (Object.keys(set).length === 0) return;
  const state = stateOf(work, entity, id);
  if (state.status === 'trash') {
    work.writes.push({ type: 'updateTrash', entity, id, set: clone(set) });
  } else {
    work.writes.push({ type: 'update', entity, id, set: clone(set) });
  }
  state.data = { ...state.data, ...clone(set) };
}

function trashEntity(work, entity, id, withDeck = false) {
  const state = stateOf(work, entity, id);
  work.writes.push({ type: 'trash', entity, id, withDeck });
  state.status = 'trash';
  state.trash = {
    deletedByDevice: work.env.deviceId ?? null,
    deletedByLabel: work.env.deviceLabel ?? null,
    deletedAt: work.env.now,
    withDeck,
  };
}

function restoreEntity(work, entity, id) {
  const state = stateOf(work, entity, id);
  work.writes.push({ type: 'restore', entity, id });
  state.status = 'live';
  state.trash = null;
}

/** Deleting a deck takes its live cards with it; they come back with it too. */
function trashDeck(work, deckId) {
  for (const card of work.loaded.deckCards?.live || []) {
    if (stateOf(work, 'card', card.id).status === 'live') trashEntity(work, 'card', card.id, true);
  }
  trashEntity(work, 'deck', deckId);
}

function restoreWithChildren(work, entity, id) {
  restoreEntity(work, entity, id);
  if (entity !== 'deck') return;
  for (const card of work.loaded.deckCards?.trashedWithDeck || []) {
    if (stateOf(work, 'card', card.id).status === 'trash') restoreEntity(work, 'card', card.id);
  }
}

function pushHistory(work, { entity, entityId, reason, deviceId, deviceLabel, at, data }) {
  work.historyCount += 1;
  work.writes.push({
    type: 'history',
    entry: {
      id: deriveId(work.op.opId || work.env.requestId || '', 'history', String(work.historyCount)),
      entity,
      entityId,
      reason,
      deviceId: deviceId ?? null,
      deviceLabel: deviceLabel ?? null,
      at: at || work.env.now,
      data: clone(data),
    },
  });
}

/** A complete item made of the item's other fields plus one copy's content. */
function fullCopy(work, entity, id, content) {
  const state = stateOf(work, entity, id);
  return { ...normalizeData(entity, state.data), ...clone(content) };
}

function conflictRow(work, entity, id) {
  return work.conflicts.get(keyOf(entity, id))?.row || null;
}

function ensureConflict(work, entity, id, reason, currentMeta) {
  const key = keyOf(entity, id);
  const existing = work.conflicts.get(key);
  if (existing?.row && existing.row.status === 'open') return existing.row;
  const state = stateOf(work, entity, id);
  const row = {
    // A resolved conflict is kept under its own id, so a later conflict on the
    // same item needs a different one even inside the same operation.
    id: deriveId(work.op.opId, 'conflict', entity, id),
    entity,
    entityId: id,
    deckId: entity === 'card' ? state.data?.deckId ?? null : null,
    reason,
    status: 'open',
    createdAt: work.env.now,
    resolvedAt: null,
    resolution: null,
    current: {
      deviceId: currentMeta?.deviceId ?? null,
      deviceLabel: currentMeta?.deviceLabel ?? null,
      at: currentMeta?.at || work.env.now,
      deleted: state.status !== 'live',
      data: contentOf(entity, state.data),
    },
    candidates: [],
  };
  work.conflicts.set(key, { row, before: null, replaces: existing?.row || null, replacesBefore: existing?.before ?? null });
  return row;
}

/** One candidate per device: a newer copy from the same device replaces the older, which goes to history. */
function addCandidate(work, row, candidate) {
  const index = row.candidates.findIndex((entry) => (entry.deviceId ?? null) === (candidate.deviceId ?? null));
  if (index < 0) {
    row.candidates.push(candidate);
    return;
  }
  const previous = row.candidates[index];
  if (previous.deleted === candidate.deleted && (candidate.deleted || sameContent(row.entity, previous.data, candidate.data))) {
    return;
  }
  if (!previous.deleted) {
    pushHistory(work, {
      entity: row.entity,
      entityId: row.entityId,
      reason: 'conflict_replaced',
      deviceId: previous.deviceId,
      deviceLabel: previous.deviceLabel,
      at: previous.at,
      data: fullCopy(work, row.entity, row.entityId, previous.data),
    });
  }
  row.candidates[index] = candidate;
}

function finishConflicts(work) {
  for (const [key, entry] of work.conflicts) {
    const row = entry.row;
    if (row.status === 'open') {
      const state = work.state.get(key) || MISSING;
      if (normalizeConflict(row, state)) {
        row.current.deviceId = work.env.deviceId ?? null;
        row.current.deviceLabel = work.env.deviceLabel ?? null;
        row.current.at = work.env.now;
      }
      closeIfEmpty(work, row);
    }
    if (entry.replaces && JSON.stringify(entry.replaces) !== entry.replacesBefore) {
      work.writes.push({ type: 'conflict', conflict: entry.replaces });
    }
    // A conflict that was opened and closed inside one operation never existed.
    if (entry.before === null && row.status !== 'open') continue;
    if (JSON.stringify(row) !== entry.before) work.writes.push({ type: 'conflict', conflict: row });
  }
}

const ENTITY_WRITES = new Set(['insert', 'update', 'trash', 'restore']);

function finish(work, status, primary) {
  finishConflicts(work);
  let finalStatus = status;
  if (finalStatus === 'noop' && work.writes.some((write) => ENTITY_WRITES.has(write.type))) finalStatus = 'applied';
  const result = { opId: work.op.opId ?? null, status: finalStatus };

  const target = primary || (work.loaded.target ? { entity: work.loaded.target.entity, id: work.loaded.target.id } : null);
  const touched = (entry) => entry.row.status === 'open' && JSON.stringify(entry.row) !== entry.before;
  const own = target ? work.conflicts.get(keyOf(target.entity, target.id)) : null;
  let reported = null;
  if (own && own.row.status === 'open' && (finalStatus === 'conflict' || touched(own))) reported = own.row;
  if (!reported) {
    for (const entry of work.conflicts.values()) {
      if (touched(entry)) {
        reported = entry.row;
        break;
      }
    }
  }
  if (reported) result.conflict = wireConflict(reported, stateOf(work, reported.entity, reported.entityId));
  return { result, writes: work.writes, primary: target };
}

function rejected(op, code, message) {
  return { result: { opId: op.opId ?? null, status: 'rejected', error: { code, message } }, writes: [], primary: null };
}

const FORBIDDEN = (op) => rejected(op, 'FORBIDDEN', 'This item belongs to another account.');
const NOT_FOUND = (op, message = 'This item does not exist.') => rejected(op, 'NOT_FOUND', message);

function opTime(work) {
  return isIso(work.op.at) ? toIso(work.op.at) : work.env.now;
}

function cleanValue(entity, field, value) {
  if (value === undefined) return undefined;
  const cls = FIELD_CLASSES[entity][field];
  if (cls === 'set') return normalizeTags(value);
  if (cls === 'list') return normalizeQuestions(value);
  if (TIMESTAMP_FIELDS.has(field)) return value === null ? null : toIso(value);
  if (field === 'interval' || field === 'repetitions') return Math.round(value);
  return clone(value);
}

/**
 * The highest position among a deck's live cards, counting the cards this
 * operation has itself brought back or added.
 */
function lastPosition(work, deckId) {
  let last = work.loaded.positions?.max ?? 0;
  for (const [key, state] of work.state) {
    if (!key.startsWith('card:') || state.status !== 'live' || state.data?.deckId !== deckId) continue;
    if (typeof state.data.position === 'number' && state.data.position > last) last = state.data.position;
  }
  return last;
}

function buildNew(work) {
  const { op, loaded } = work;
  const patch = op.patch;
  // A new item's times come from the device that made it.
  const created = isIso(patch.createdAt) ? toIso(patch.createdAt) : opTime(work);
  const get = (field, fallback) => {
    const value = cleanValue(op.entity, field, patch[field]);
    return value === undefined || value === null ? fallback : value;
  };
  if (op.entity === 'deck') {
    return {
      name: get('name', ''),
      category: get('category', null),
      tags: get('tags', []),
      language: get('language', null),
      // A deck may only point at a file its owner has; anything else is dropped.
      fileId: patch.fileId && loaded.fileOwned ? patch.fileId : null,
      fileName: get('fileName', null),
      createdAt: created,
      lastReviewed: null,
    };
  }
  if (op.entity === 'card') {
    return {
      deckId: patch.deckId,
      question: get('question', ''),
      answer: get('answer', ''),
      citation: get('citation', null),
      position: get('position', lastPosition(work, patch.deckId) + 1),
      easeFactor: get('easeFactor', 2.5),
      interval: get('interval', 1),
      repetitions: get('repetitions', 0),
      // A card that was never reviewed is due straight away.
      nextDue: get('nextDue', created),
      lastReviewed: get('lastReviewed', null),
      createdAt: created,
    };
  }
  return {
    title: get('title', ''),
    description: get('description', null),
    questions: get('questions', []),
    tags: get('tags', []),
    category: get('category', null),
    difficulty: get('difficulty', null),
    sourceType: get('sourceType', 'manual'),
    createdAt: created,
  };
}

/**
 * Field-by-field merge of a patch into a live item (§5). `base` is undefined
 * for a `put` onto an existing id and for a patch sent without one.
 * Returns the status: noop | applied | merged | conflict.
 */
function mergeInto(work, entity, id, patch, base, reason) {
  const state = stateOf(work, entity, id);
  const current = state.data;
  const classes = FIELD_CLASSES[entity];
  const hasBase = Boolean(base) && typeof base === 'object';
  const side = {}; // set + order fields: always applied
  const content = {};
  const intended = {};
  const conflicting = [];
  let merged = false;

  for (const field of Object.keys(patch)) {
    const cls = classes[field];
    const next = cleanValue(entity, field, patch[field]);
    if (!cls || next === undefined) continue;
    const hasFieldBase = hasBase && Object.prototype.hasOwnProperty.call(base, field);
    if (cls === 'order') {
      if (!deepEqual(current[field], next)) side[field] = next;
    } else if (cls === 'set') {
      const result = mergeTags(current[field], next, hasFieldBase ? base[field] : undefined);
      if (!deepEqual(result, normalizeTags(current[field]))) side[field] = result;
      if (!deepEqual(result, next)) merged = true;
    } else if (cls === 'content') {
      intended[field] = next;
      if (deepEqual(current[field], next)) continue;
      if (hasFieldBase && deepEqual(current[field], base[field])) content[field] = next;
      else conflicting.push(field);
    } else if (cls === 'list') {
      intended[field] = next;
      const result = mergeQuestions(current[field], next, hasFieldBase ? base[field] : undefined);
      if (result.conflict) {
        conflicting.push(field);
      } else if (!deepEqual(result.value, normalizeQuestions(current[field]))) {
        content[field] = result.value;
        if (!deepEqual(result.value, next)) merged = true;
      }
    }
    // fixed and schedule fields are never changed by a put or patch
  }

  if (conflicting.length > 0) {
    // None of the content fields are applied: the student compares complete
    // copies, not a half-merged item. Tags and ordering still go through.
    const copy = { ...contentOf(entity, current), ...intended };
    updateEntity(work, entity, id, side);
    const row = ensureConflict(work, entity, id, reason);
    addCandidate(work, row, {
      id: deriveId(work.op.opId, 'candidate'),
      deviceId: work.env.deviceId ?? null,
      deviceLabel: work.env.deviceLabel ?? null,
      at: opTime(work),
      deleted: false,
      data: copy,
    });
    return 'conflict';
  }

  const updates = { ...side, ...content };
  if (Object.keys(updates).length === 0) return 'noop';
  updateEntity(work, entity, id, updates);
  return merged ? 'merged' : 'applied';
}

/**
 * A card needs its deck to be live. A deck that is in the trash is restored
 * together with the cards that were deleted with it, and — unless this same
 * device deleted it — a conflict on the deck records the deletion (§5.3).
 */
function ensureDeckLive(work, deckId) {
  const deck = stateOf(work, 'deck', deckId);
  if (deck.status !== 'trash') return;
  const trash = deck.trash || {};
  restoreWithChildren(work, 'deck', deckId);
  if ((trash.deletedByDevice ?? null) === (work.env.deviceId ?? null) && work.env.deviceId) return;
  const row = ensureConflict(work, 'deck', deckId, 'parent_deleted', {
    deviceId: work.env.deviceId,
    deviceLabel: work.env.deviceLabel,
    at: work.env.now,
  });
  addCandidate(work, row, {
    id: deriveId(work.op.opId, 'parent-deleted'),
    deviceId: trash.deletedByDevice ?? null,
    deviceLabel: trash.deletedByLabel ?? null,
    at: trash.deletedAt || work.env.now,
    deleted: true,
    data: contentOf('deck', deck.data),
  });
}

function deckProblem(work) {
  const deck = work.loaded.deck;
  if (!deck || deck.status === 'missing') return NOT_FOUND(work.op, 'The deck this card belongs to does not exist.');
  if (deck.status === 'foreign') return FORBIDDEN(work.op);
  return null;
}

// ───────────────────────────── put / patch / delete ─────────────────────────────

function decidePut(work) {
  const { op } = work;
  const { entity, id } = op;
  const initial = stateOf(work, entity, id);

  if (entity === 'card') {
    const problem = deckProblem(work);
    if (problem) return problem;
    const deckId = initial.data?.deckId ?? op.patch.deckId;
    ensureDeckLive(work, deckId);
  }

  if (stateOf(work, entity, id).status === 'missing') {
    insertEntity(work, entity, id, buildNew(work));
    return finish(work, 'applied');
  }
  // In the trash: bring the item back (schedule and all), then treat the put
  // like any other put onto an existing id.
  if (stateOf(work, entity, id).status === 'trash') restoreWithChildren(work, entity, id);
  return finish(work, mergeInto(work, entity, id, op.patch, undefined, 'create_collision'));
}

function decidePatch(work) {
  const { op } = work;
  const { entity, id } = op;
  const target = stateOf(work, entity, id);
  if (target.status === 'missing') return NOT_FOUND(op);

  if (target.status === 'trash') {
    const deck = entity === 'card' ? work.loaded.deck : null;
    if (deck && deck.status === 'foreign') return FORBIDDEN(op);
    if (deck && deck.status === 'trash' && target.trash?.withDeck) {
      // The card went with its deck: the edit brings both back.
      ensureDeckLive(work, deck.id);
    } else {
      return patchTrashed(work);
    }
  }
  return finish(work, mergeInto(work, entity, id, op.patch, op.base, 'edit_edit'));
}

/** An edit for an item that stays deleted: the edited copy becomes a candidate (§5.3). */
function patchTrashed(work) {
  const { op, env } = work;
  const { entity, id } = op;
  const target = stateOf(work, entity, id);
  const classes = FIELD_CLASSES[entity];
  const hasBase = Boolean(op.base) && typeof op.base === 'object';
  const side = {};
  const copy = contentOf(entity, target.data);
  let edited = false;

  for (const field of Object.keys(op.patch)) {
    const cls = classes[field];
    const next = cleanValue(entity, field, op.patch[field]);
    if (!cls || next === undefined) continue;
    if (cls === 'order') {
      if (!deepEqual(target.data[field], next)) side[field] = next;
    } else if (cls === 'set') {
      const hasFieldBase = hasBase && Object.prototype.hasOwnProperty.call(op.base, field);
      const result = mergeTags(target.data[field], next, hasFieldBase ? op.base[field] : undefined);
      if (!deepEqual(result, normalizeTags(target.data[field]))) side[field] = result;
    } else if (cls === 'content' || cls === 'list') {
      if (!deepEqual(copy[field], next)) {
        copy[field] = next;
        edited = true;
      }
    }
  }
  updateEntity(work, entity, id, side);
  // Tags and ordering are kept on the deleted copy, so they are there if it comes back.
  if (!edited) return finish(work, Object.keys(side).length > 0 ? 'merged' : 'noop');

  const trash = target.trash || {};
  const row = ensureConflict(work, entity, id, 'delete_edit', {
    deviceId: trash.deletedByDevice,
    deviceLabel: trash.deletedByLabel,
    at: trash.deletedAt,
  });
  addCandidate(work, row, {
    id: deriveId(op.opId, 'candidate'),
    deviceId: env.deviceId ?? null,
    deviceLabel: env.deviceLabel ?? null,
    at: opTime(work),
    deleted: false,
    data: copy,
  });
  return finish(work, 'conflict');
}

function decideDelete(work) {
  const { op, loaded, env } = work;
  const { entity, id } = op;
  const target = stateOf(work, entity, id);
  // Deleting what is already gone (or was never there) is nothing to do.
  if (target.status !== 'live') return finish(work, 'noop');

  const base = op.base && typeof op.base === 'object' ? op.base : {};
  const seen = contentOf(entity, base);
  let matches = sameContent(entity, contentOf(entity, target.data), seen);
  if (matches && entity === 'deck') {
    const seenCards = base.cards && typeof base.cards === 'object' ? base.cards : {};
    matches = (loaded.deckCards?.live || []).every((card) => {
      const known = seenCards[card.id];
      return Boolean(known) && deepEqual(known.question, card.data.question) && deepEqual(known.answer, card.data.answer);
    });
    // A card with an unresolved conflict is a card that changed elsewhere.
    if ((loaded.cardConflicts ?? 0) > 0) matches = false;
  }
  const open = conflictRow(work, entity, id)?.status === 'open';

  if (matches && !open) {
    if (entity === 'deck') trashDeck(work, id);
    else trashEntity(work, entity, id);
    return finish(work, 'applied');
  }

  // Low confidence: the item stays and "deleted on <device>" becomes a candidate.
  const row = ensureConflict(work, entity, id, 'edit_delete');
  addCandidate(work, row, {
    id: deriveId(op.opId, 'candidate'),
    deviceId: env.deviceId ?? null,
    deviceLabel: env.deviceLabel ?? null,
    at: opTime(work),
    deleted: true,
    data: contentOf(entity, target.data),
  });
  return finish(work, 'conflict');
}

// ───────────────────────────── review ─────────────────────────────

function decideReview(work) {
  const { op, env } = work;
  const card = stateOf(work, 'card', op.id);
  if (card.status === 'missing') return NOT_FOUND(op, 'This card does not exist.');

  const reviewedAt = toIso(op.at);
  const schedule = {
    easeFactor: op.schedule.easeFactor,
    interval: Math.round(op.schedule.interval),
    repetitions: Math.round(op.schedule.repetitions),
    nextDue: op.schedule.nextDue ? toIso(op.schedule.nextDue) : null,
  };
  // Every review is kept, whether or not it ends up setting the schedule.
  work.writes.push({
    type: 'reviewLog',
    entry: {
      id: op.opId,
      cardId: op.id,
      deckId: card.data.deckId ?? null,
      quality: op.quality,
      reviewedAt,
      schedule,
      deviceId: env.deviceId ?? null,
    },
  });

  if (!isLater(reviewedAt, card.data.lastReviewed)) {
    return finish(work, card.status === 'live' ? 'merged' : 'noop');
  }
  updateEntity(work, 'card', op.id, { ...schedule, lastReviewed: reviewedAt });
  if (card.status !== 'live') return finish(work, 'noop');

  const deck = work.loaded.deck;
  if (deck && deck.status === 'live' && isLater(reviewedAt, deck.data.lastReviewed)) {
    updateEntity(work, 'deck', deck.id, { lastReviewed: reviewedAt });
  }
  return finish(work, 'applied');
}

// ───────────────────────────── resolve ─────────────────────────────

function archiveCandidates(work, row, candidates) {
  for (const candidate of candidates) {
    if (candidate.deleted) continue; // a "deleted" copy holds no content of its own
    pushHistory(work, {
      entity: row.entity,
      entityId: row.entityId,
      reason: 'conflict_unchosen',
      deviceId: candidate.deviceId,
      deviceLabel: candidate.deviceLabel,
      at: candidate.at,
      data: fullCopy(work, row.entity, row.entityId, candidate.data),
    });
  }
}

function closeConflict(work, row, resolution) {
  row.status = 'resolved';
  row.resolution = resolution;
  row.resolvedAt = work.env.now;
}

function suffixed(text, label) {
  return `${text ?? ''} (${label})`;
}

/** "Keep all": one candidate becomes a new item next to the original. Returns false if it cannot. */
function createCopy(work, row, candidate, slot) {
  const { loaded, env } = work;
  const entity = row.entity;
  const original = stateOf(work, entity, row.entityId);
  const base = normalizeData(entity, original.data);
  const label = candidate.deviceLabel || 'another device';
  const newId = deriveId(candidate.id, 'copy');

  if (entity === 'card') {
    const deck = stateOf(work, 'deck', base.deckId);
    if (deck.status !== 'live') return false;
    let position = base.position ?? 0;
    if (original.status === 'live') {
      const next = loaded.positions?.next;
      position = next !== null && next !== undefined ? (slot.previous + next) / 2 : slot.previous + 1;
      slot.previous = position;
    }
    insertEntity(work, 'card', newId, { ...base, ...clone(candidate.data), position, createdAt: env.now });
    return true;
  }

  if (entity === 'deck') {
    insertEntity(work, 'deck', newId, {
      ...base,
      ...clone(candidate.data),
      name: suffixed(candidate.data.name ?? base.name, label),
      createdAt: env.now,
      lastReviewed: null,
    });
    const cards = original.status === 'live' ? loaded.deckCards?.live : loaded.deckCards?.trashedWithDeck;
    for (const card of cards || []) {
      insertEntity(work, 'card', deriveId(newId, card.id), { ...normalizeData('card', card.data), deckId: newId });
    }
    return true;
  }

  insertEntity(work, 'quiz', newId, {
    ...base,
    ...clone(candidate.data),
    title: suffixed(candidate.data.title ?? base.title, label),
    createdAt: env.now,
  });
  return true;
}

function decideResolve(work) {
  const { op, loaded } = work;
  const stored = loaded.conflict;
  // Unknown, someone else's, or already resolved: the first resolution won.
  if (!stored || stored.status !== 'open') return finish(work, 'noop', null);

  const entity = stored.entity;
  const id = stored.entityId;
  const primary = { entity, id };
  const row = conflictRow(work, entity, id);
  if (!row || row.status !== 'open') return finish(work, 'noop', primary); // nothing left to decide

  const target = stateOf(work, entity, id);
  const choice = op.choice === 'keep_all' ? 'all' : op.choice;

  if (choice === 'current') {
    archiveCandidates(work, row, row.candidates);
    closeConflict(work, row, 'current');
    return finish(work, 'applied', primary);
  }

  if (choice === 'all') {
    if (entity === 'card' && target.status !== 'live') ensureDeckLive(work, target.data?.deckId);
    const slot = { previous: target.data?.position ?? 0 };
    for (const candidate of row.candidates) {
      if (candidate.deleted) continue;
      if (!createCopy(work, row, candidate, slot)) archiveCandidates(work, row, [candidate]);
    }
    closeConflict(work, row, 'all');
    return finish(work, 'applied', primary);
  }

  const chosen = row.candidates.find((candidate) => candidate.id === choice);
  if (!chosen) {
    // The copy the student picked has since been replaced (it is in history).
    // Nothing is applied; the conflict is handed back for another look.
    return finish(work, 'conflict', primary);
  }

  if (chosen.deleted) {
    if (target.status === 'live') {
      if (entity === 'deck') trashDeck(work, id);
      else trashEntity(work, entity, id);
    }
  } else {
    if (target.status !== 'live' && entity === 'card') {
      const deck = stateOf(work, 'deck', target.data?.deckId);
      if (deck.status !== 'live' && deck.status !== 'trash') {
        return NOT_FOUND(op, 'The deck this card belongs to no longer exists.');
      }
    }
    // The copy that is live now loses: keep it in history before replacing it.
    pushHistory(work, {
      entity,
      entityId: id,
      reason: 'conflict_unchosen',
      deviceId: row.current.deviceId,
      deviceLabel: row.current.deviceLabel,
      at: row.current.at,
      data: fullCopy(work, entity, id, row.current.data),
    });
    if (target.status !== 'live') {
      if (entity === 'card') ensureDeckLive(work, target.data.deckId);
      if (stateOf(work, entity, id).status === 'trash') restoreWithChildren(work, entity, id);
    }
    const live = stateOf(work, entity, id).data;
    const set = {};
    for (const field of COPY_FIELDS[entity]) {
      if (!deepEqual(live[field], chosen.data[field])) set[field] = clone(chosen.data[field]);
    }
    updateEntity(work, entity, id, set);
  }

  archiveCandidates(work, row, row.candidates.filter((candidate) => candidate.id !== chosen.id));
  closeConflict(work, row, chosen.id);
  return finish(work, 'applied', primary);
}

// ───────────────────────────── entry points ─────────────────────────────

/**
 * Decide one content operation (put / patch / delete / review / resolve).
 *
 * @param {object} op      a validated operation (see validateOp)
 * @param {object} loaded  current state, as loaded by the store:
 *   `target`        `{ entity, id, status: 'live'|'trash'|'missing'|'foreign', data, trash? }`
 *   `conflict`      the stored open conflict on the target (for `resolve`: the conflict named by the op, any status)
 *   `deck`          for cards: the parent deck in the same shape as `target`
 *   `deckConflict`  the stored open conflict on that deck
 *   `deckCards`     `{ live: [{ id, data }], trashedWithDeck: [{ id, data }] }`
 *   `cardConflicts` number of live cards of the deck that have an open conflict
 *   `positions`     `{ max, next }` — highest position in the deck, and the next one after the target card
 *   `fileOwned`     whether `patch.fileId` names a file of this user
 * @param {object} env     `{ deviceId, deviceLabel, now }` — `now` is an ISO string supplied by the caller
 * @returns {{ result: object, writes: object[], primary: { entity: string, id: string } | null }}
 */
export function decide(op, loaded, env) {
  if (loaded.target?.status === 'foreign') return FORBIDDEN(op);
  if (loaded.deck?.status === 'foreign') return FORBIDDEN(op);
  const work = createWork(op, loaded, env);
  switch (op.kind) {
    case 'put': return decidePut(work);
    case 'patch': return decidePatch(work);
    case 'delete': return decideDelete(work);
    case 'review': return decideReview(work);
    case 'resolve': return decideResolve(work);
    default: return rejected(op, 'VALIDATION', 'unknown operation kind');
  }
}

/**
 * Events (`flashcard_session`, `quiz_attempt`) are recorded by a service, not
 * merged; the only thing decided here is whether the item they belong to can
 * take them. Returns a `rejected` result, or `null` to go ahead.
 */
export function checkEventParent(op, parent) {
  if (!parent || parent.status === 'missing' || parent.status === 'trash') {
    const what = op.kind === 'quiz_attempt' ? 'quiz' : 'deck';
    return { opId: op.opId, status: 'rejected', error: { code: 'NOT_FOUND', message: `This ${what} no longer exists.` } };
  }
  if (parent.status === 'foreign') {
    return { opId: op.opId, status: 'rejected', error: { code: 'FORBIDDEN', message: 'This item belongs to another account.' } };
  }
  return null;
}

/**
 * Bring a history or trash entry back as a NEW item (§6.4).
 *
 * @param {object} entry   `{ id, source: 'history'|'trash', entity, entityId, data }`
 * @param {object} loaded  `target` (the original item), `deck` (for cards), `deckCards`, `positions`
 * @param {object} env     `{ now, newId }` — `newId` is the id for the new item
 * @returns {{ error?: { status, code, message }, writes: object[], primary?: object }}
 */
export function decideRestore(entry, loaded, env) {
  const work = createWork({ opId: null }, loaded, { ...env, requestId: env.newId });
  const entity = entry.entity;
  const original = loaded.target || MISSING;
  const data = normalizeData(entity, entry.data);
  const newId = env.newId;

  if (entity === 'card') {
    const deck = loaded.deck;
    if (!deck || deck.status !== 'live') {
      return {
        error: { status: 409, code: 'PARENT_DELETED', message: 'The deck this card belonged to was deleted. Restore the deck first.' },
        writes: [],
      };
    }
    insertEntity(work, 'card', newId, { ...data, position: (loaded.positions?.max ?? 0) + 1, createdAt: env.now });
  } else if (entity === 'deck') {
    insertEntity(work, 'deck', newId, {
      ...data,
      name: original.status === 'live' ? suffixed(data.name, 'restored') : data.name,
      createdAt: env.now,
    });
    const cards = entry.source === 'history' && original.status === 'live'
      ? loaded.deckCards?.live
      : loaded.deckCards?.trashedWithDeck;
    for (const card of cards || []) {
      insertEntity(work, 'card', deriveId(newId, card.id), { ...normalizeData('card', card.data), deckId: newId });
    }
  } else {
    insertEntity(work, 'quiz', newId, {
      ...data,
      title: original.status === 'live' ? suffixed(data.title, 'restored') : data.title,
      sourceType: data.sourceType ?? 'manual',
      createdAt: env.now,
    });
  }
  return { writes: work.writes, primary: { entity, id: newId } };
}
