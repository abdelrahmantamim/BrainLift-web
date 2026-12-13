/**
 * The sync service: push / pull / history / restore on top of a store.
 *
 * This module knows the protocol (docs/OFFLINE_SYNC.md §4) but not where data
 * lives. It is given a store — `memoryStore.js` or `pgStore.js` — and drives
 * the pure merge core against it: look up the stored result of an operation,
 * otherwise load the items it touches, let `decide()` say what to write, write
 * it, and store the result, all inside one store transaction per operation.
 *
 * No Node-only API is used here, so the browser test-suite can run the same
 * service against the in-memory store.
 *
 * Store interface
 *   store.transaction(userId, device, fn(tx))  atomic, and serialized per user
 *   store.pull(userId, cursor, limit)   → { changes, cursor, hasMore, conflicts: [{ row, state }] }
 *   store.listHistory(userId, query)    → HistoryEntry[]
 *   store.isPermanentError?(error)      → true when retrying the operation cannot succeed
 *   tx.getOpResult(opId) / tx.saveOpResult(opId, stored)
 *   tx.getEntity(entity, id)            → { entity, id, status, data, version?, trash? }
 *   tx.getOpenConflict(entity, id) / tx.getConflict(conflictId)
 *   tx.getDeckCards(deckId)             → { live: [{ id, data }], trashedWithDeck: [{ id, data }] }
 *   tx.countCardConflicts(deckId) / tx.getPositions(deckId, after) / tx.fileOwned(fileId)
 *   tx.apply(write)                     → Change | Change[] | null
 *   tx.noteQuizAttempt(attempt)         → Change | null
 *   tx.getHistoryEntry(id)              → { id, source, entity, entityId, data } | null
 */
import {
  ENTITIES,
  EVENT_KINDS,
  checkEventParent,
  decide,
  decideRestore,
  isUuid,
  validateOp,
  viewConflict,
} from './mergeCore.js';

export const MAX_OPS_PER_PUSH = 100;
export const MAX_PULL_LIMIT = 500;
const MAX_HISTORY_ENTRIES = 200;
const TRASH_ID_RE = /^trash-(deck|card|quiz)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** A request the service refuses as a whole (bad envelope, unknown history entry, …). */
export class SyncError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
    this.code = code;
  }
}

/** The id under which a trash entry is listed in history. */
export const trashHistoryId = (entity, id) => `trash-${entity}-${id}`;

export function parseHistoryId(id) {
  if (isUuid(id)) return { source: 'history', id };
  const match = typeof id === 'string' ? TRASH_ID_RE.exec(id) : null;
  if (match) return { source: 'trash', entity: match[1].toLowerCase(), entityId: match[2].toLowerCase() };
  return null;
}

async function loadItem(tx, entity, id, { deckIdHint = null, cards = false, fileId = null } = {}) {
  const target = await tx.getEntity(entity, id);
  const loaded = { target };
  if (target.status === 'foreign') return loaded;
  loaded.conflict = await tx.getOpenConflict(entity, id);

  if (entity === 'card') {
    const deckId = target.data?.deckId ?? deckIdHint;
    if (!deckId) {
      loaded.deck = { entity: 'deck', id: null, status: 'missing', data: null };
      return loaded;
    }
    loaded.deck = await tx.getEntity('deck', deckId);
    if (loaded.deck.status === 'trash') {
      loaded.deckCards = await tx.getDeckCards(deckId);
      loaded.deckConflict = await tx.getOpenConflict('deck', deckId);
    }
    if (loaded.deck.status === 'live' || loaded.deck.status === 'trash') {
      loaded.positions = await tx.getPositions(deckId, target.data?.position ?? null);
    }
  }

  if (entity === 'deck') {
    if (cards || target.status === 'trash') {
      loaded.deckCards = await tx.getDeckCards(id);
      loaded.cardConflicts = await tx.countCardConflicts(id);
    }
    if (fileId) loaded.fileOwned = await tx.fileOwned(fileId);
  }
  return loaded;
}

async function loadFor(tx, op) {
  if (op.kind === 'resolve') {
    const conflict = await tx.getConflict(op.conflictId);
    if (!conflict || conflict.status !== 'open') return { conflict };
    const loaded = await loadItem(tx, conflict.entity, conflict.entityId, { cards: true });
    return { ...loaded, conflict };
  }
  if (op.kind === 'review') return loadItem(tx, 'card', op.id);
  return loadItem(tx, op.entity, op.id, {
    deckIdHint: op.patch?.deckId ?? null,
    cards: op.kind !== 'patch',
    fileId: op.kind === 'put' ? op.patch.fileId ?? null : null,
  });
}

async function applyWrites(tx, writes) {
  const changes = new Map();
  for (const write of writes) {
    const out = await tx.apply(write);
    for (const change of Array.isArray(out) ? out : [out]) {
      if (change) changes.set(`${change.entity}:${change.id}`, change);
    }
  }
  return changes;
}

function withRecords(result, changes, primary) {
  const out = { ...result };
  const own = primary ? changes.get(`${primary.entity}:${primary.id}`) : null;
  if (own) out.record = own;
  if (changes.size > (own ? 1 : 0)) out.records = [...changes.values()].sort((a, b) => a.version - b.version);
  return out;
}

/** What is kept in the op ledger: enough to answer a retry, without copies of the items. */
function compact(result) {
  const stored = { status: result.status };
  if (result.error) stored.error = result.error;
  if (result.conflict) stored.conflictId = result.conflict.id;
  return stored;
}

function asDuplicate(opId, stored) {
  const out = { opId, status: 'duplicate', originalStatus: stored.status };
  if (stored.error) out.error = stored.error;
  if (stored.conflictId) out.conflictId = stored.conflictId;
  return out;
}

const rejectedResult = (opId, code, message) => ({ opId, status: 'rejected', error: { code, message } });

/** True for an error from an effect that means "this can never succeed" (a 4xx-style failure). */
function isPermanentEffectError(error) {
  return Boolean(error) && typeof error.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 429;
}

/**
 * @param {object} options
 * @param {object} options.store
 * @param {{ completeFlashcardSession: Function, recordQuizAttempt: Function }} options.effects
 *        the two side-effecting services; both must be idempotent on their id
 * @param {() => string} [options.now]    ISO timestamp source
 * @param {() => string} [options.newId]  UUID source for items restored from history
 */
export function createSyncService({ store, effects, now, newId }) {
  const clock = now || (() => new Date().toISOString());
  const makeId = newId || (() => globalThis.crypto.randomUUID());

  async function processContentOp(userId, device, op) {
    const run = () => store.transaction(userId, device, async (tx) => {
      const prior = await tx.getOpResult(op.opId);
      if (prior) return asDuplicate(op.opId, prior);
      const loaded = await loadFor(tx, op);
      const decision = decide(op, loaded, { deviceId: device.deviceId, deviceLabel: device.deviceLabel, now: clock() });
      const changes = await applyWrites(tx, decision.writes);
      const result = withRecords(decision.result, changes, decision.primary);
      await tx.saveOpResult(op.opId, compact(result));
      return result;
    });
    try {
      return await run();
    } catch (error) {
      if (!store.isPermanentError || !store.isPermanentError(error)) throw error;
      // The database refused the data itself (too long, wrong type, a broken
      // reference). Sending it again cannot work, so the device is told.
      const result = rejectedResult(op.opId, 'INVALID', 'This change could not be saved.');
      return store.transaction(userId, device, async (tx) => {
        const prior = await tx.getOpResult(op.opId);
        if (prior) return asDuplicate(op.opId, prior);
        await tx.saveOpResult(op.opId, compact(result));
        return result;
      });
    }
  }

  async function processEvent(userId, device, op) {
    const isAttempt = op.kind === 'quiz_attempt';
    const early = await store.transaction(userId, device, async (tx) => {
      const prior = await tx.getOpResult(op.opId);
      if (prior) return asDuplicate(op.opId, prior);
      const parent = await tx.getEntity(isAttempt ? 'quiz' : 'deck', isAttempt ? op.quizId : op.deckId);
      const refused = checkEventParent(op, parent);
      if (!refused) return null;
      await tx.saveOpResult(op.opId, compact(refused));
      return refused;
    });
    if (early) return early;

    // The service runs outside any store transaction: it opens its own, and
    // it is idempotent on the event id, so a crash between the two steps is
    // repaired by the retry.
    let outcome = null;
    let refused = null;
    try {
      outcome = isAttempt
        ? await effects.recordQuizAttempt({
          userId,
          attemptId: op.id,
          quizId: op.quizId,
          score: op.score,
          totalQuestions: op.totalQuestions,
          answers: op.answers ?? [],
          timeSpent: op.timeSpent ?? 0,
          startTime: op.startTime ?? null,
          endTime: op.endTime ?? op.at ?? null,
        })
        : await effects.completeFlashcardSession({
          userId,
          completionId: op.id,
          deckId: op.deckId,
          cardIds: op.cardIds,
          correctAnswers: op.correctAnswers,
          startTime: op.startTime,
          endTime: op.endTime,
        });
    } catch (error) {
      if (!isPermanentEffectError(error)) throw error;
      refused = rejectedResult(op.opId, error.code || 'INVALID', error.message || 'This could not be recorded.');
    }

    return store.transaction(userId, device, async (tx) => {
      const prior = await tx.getOpResult(op.opId);
      if (prior) return asDuplicate(op.opId, prior);
      let result = refused;
      if (!result) {
        result = { opId: op.opId, status: outcome && outcome.duplicate ? 'noop' : 'applied' };
        if (isAttempt) {
          const record = await tx.noteQuizAttempt({
            attemptId: op.id,
            quizId: op.quizId,
            score: outcome && typeof outcome.score === 'number' ? outcome.score : op.score,
            completedAt: op.endTime ?? op.at ?? clock(),
          });
          if (record) result.record = record;
        }
      }
      await tx.saveOpResult(op.opId, compact(result));
      return result;
    });
  }

  async function processOp(userId, device, op) {
    const problem = validateOp(op);
    if (problem) {
      return { opId: op && typeof op.opId === 'string' ? op.opId : null, status: 'rejected', error: problem };
    }
    return EVENT_KINDS.includes(op.kind) ? processEvent(userId, device, op) : processContentOp(userId, device, op);
  }

  return {
    /** `{ deviceId, deviceLabel, ops }` → `{ results }`, one result per op, in order. */
    async push(userId, body) {
      const { deviceId, deviceLabel, ops } = body || {};
      if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 200) {
        throw new SyncError(400, 'VALIDATION', 'deviceId is required');
      }
      if (deviceLabel !== undefined && deviceLabel !== null && (typeof deviceLabel !== 'string' || deviceLabel.length > 200)) {
        throw new SyncError(400, 'VALIDATION', 'deviceLabel must be text');
      }
      if (!Array.isArray(ops)) throw new SyncError(400, 'VALIDATION', 'ops must be a list');
      if (ops.length > MAX_OPS_PER_PUSH) {
        throw new SyncError(400, 'TOO_MANY_OPS', `At most ${MAX_OPS_PER_PUSH} operations per push`);
      }
      const device = { deviceId, deviceLabel: deviceLabel || null };
      const results = [];
      for (const op of ops) {
        results.push(await processOp(userId, device, op));
      }
      return { results };
    },

    /** `{ cursor, limit }` → `{ changes, conflicts, cursor, hasMore }`. */
    async pull(userId, { cursor = 0, limit = MAX_PULL_LIMIT } = {}) {
      const from = Number(cursor ?? 0);
      if (!Number.isSafeInteger(from) || from < 0) throw new SyncError(400, 'VALIDATION', 'cursor must be a non-negative integer');
      let size = Number(limit ?? MAX_PULL_LIMIT);
      if (!Number.isSafeInteger(size) || size < 1) throw new SyncError(400, 'VALIDATION', 'limit must be a positive integer');
      size = Math.min(size, MAX_PULL_LIMIT);

      const page = await store.pull(userId, from, size);
      const conflicts = [];
      for (const { row, state } of page.conflicts) {
        const view = viewConflict(row, state);
        if (view) conflicts.push(view);
      }
      conflicts.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
      return { changes: page.changes, conflicts, cursor: page.cursor, hasMore: page.hasMore };
    },

    /** `{ section }` or `{ entity, entityId }` → `{ entries }`, newest first. */
    async history(userId, query) {
      const { section, entity, entityId } = query || {};
      let filter;
      if (section !== undefined && section !== null && section !== '') {
        if (section !== 'flashcards' && section !== 'quizzes') throw new SyncError(400, 'VALIDATION', 'section must be flashcards or quizzes');
        filter = { entities: section === 'quizzes' ? ['quiz'] : ['deck', 'card'] };
      } else {
        if (!ENTITIES.includes(entity) || !isUuid(entityId)) {
          throw new SyncError(400, 'VALIDATION', 'Give either section, or entity and entityId');
        }
        filter = { entities: [entity], entityId };
      }
      const entries = await store.listHistory(userId, { ...filter, limit: MAX_HISTORY_ENTRIES });
      return { entries };
    },

    /** Bring a history or trash entry back as a new item → `{ records }`. */
    async restore(userId, historyId) {
      const parsed = parseHistoryId(historyId);
      if (!parsed) throw new SyncError(400, 'VALIDATION', 'Unknown history entry id');
      const device = { deviceId: null, deviceLabel: null };
      return store.transaction(userId, device, async (tx) => {
        const entry = await tx.getHistoryEntry(historyId);
        if (!entry) throw new SyncError(404, 'NOT_FOUND', 'This history entry does not exist.');
        const loaded = { target: await tx.getEntity(entry.entity, entry.entityId) };
        if (entry.entity === 'card') {
          const deckId = entry.data?.deckId;
          loaded.deck = isUuid(deckId)
            ? await tx.getEntity('deck', deckId)
            : { entity: 'deck', id: null, status: 'missing', data: null };
          if (loaded.deck.status === 'live') loaded.positions = await tx.getPositions(deckId, null);
        }
        if (entry.entity === 'deck') loaded.deckCards = await tx.getDeckCards(entry.entityId);

        const decision = decideRestore(entry, loaded, { now: clock(), newId: makeId() });
        if (decision.error) throw new SyncError(decision.error.status, decision.error.code, decision.error.message);
        const changes = await applyWrites(tx, decision.writes);
        return { records: [...changes.values()].sort((a, b) => a.version - b.version) };
      });
    },
  };
}
