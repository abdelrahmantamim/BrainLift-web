/**
 * In-memory sync store.
 *
 * Holds exactly what the PostgreSQL store holds (items, trash, conflicts,
 * history, the op ledger, the review log, a per-user version counter) in
 * plain Maps, behind the store interface described in `engine.js`. It exists
 * so the merge rules can be exercised thousands of times a second by the
 * randomized simulator, and so the browser test-suite has a real server to
 * talk to without a database.
 */
import { clone, deriveId, sectionOf } from './mergeCore.js';
import { parseHistoryId, trashHistoryId } from './engine.js';

const keyOf = (entity, id) => `${entity}:${id}`;

function emptyUser() {
  return {
    seq: 0,
    entities: { deck: new Map(), card: new Map(), quiz: new Map() },
    trash: new Map(),
    conflicts: new Map(),
    history: [],
    ops: new Map(),
    reviewLog: [],
    attempts: new Map(),
  };
}

/**
 * @param {object} [options]
 * @param {(userId: string, fileId: string) => boolean} [options.fileOwned]  defaults to "every file is the user's"
 * @param {() => string} [options.now]  ISO timestamp source (deletion times)
 */
export function createMemoryStore({ fileOwned = () => true, now } = {}) {
  const clock = now || (() => new Date().toISOString());
  const users = new Map();
  const owners = new Map(); // `${entity}:${id}` → userId; an id belongs to whoever created it, forever
  const queues = new Map(); // per-user promise chain: one transaction at a time, like the database lock

  const userState = (userId) => {
    if (!users.has(userId)) users.set(userId, emptyUser());
    return users.get(userId);
  };

  function quizStats(user, quizId) {
    let attempts = 0;
    let bestScore = null;
    let lastAttempt = null;
    for (const attempt of user.attempts.values()) {
      if (attempt.quizId !== quizId) continue;
      attempts += 1;
      if (bestScore === null || attempt.score > bestScore) bestScore = attempt.score;
      if (lastAttempt === null || attempt.completedAt > lastAttempt) lastAttempt = attempt.completedAt;
    }
    return { attempts, bestScore, lastAttempt };
  }

  function liveData(user, entity, id) {
    const data = clone(user.entities[entity].get(id).data);
    if (entity === 'quiz') data.stats = quizStats(user, id);
    return data;
  }

  function changeOf(user, entity, id) {
    const live = user.entities[entity].get(id);
    if (live) return { entity, id, version: live.version, deleted: false, data: liveData(user, entity, id) };
    const trashed = user.trash.get(keyOf(entity, id));
    if (trashed) return { entity, id, version: trashed.version, deleted: true, data: clone(trashed.data) };
    return null;
  }

  function entityState(userId, entity, id) {
    const key = keyOf(entity, id);
    const owner = owners.get(key);
    if (owner !== undefined && owner !== userId) return { entity, id, status: 'foreign', data: null };
    const user = userState(userId);
    const live = user.entities[entity].get(id);
    if (live) return { entity, id, status: 'live', data: liveData(user, entity, id), version: live.version };
    const trashed = user.trash.get(key);
    if (trashed) {
      return {
        entity,
        id,
        status: 'trash',
        data: clone(trashed.data),
        version: trashed.version,
        trash: {
          deletedByDevice: trashed.deletedByDevice,
          deletedByLabel: trashed.deletedByLabel,
          deletedAt: trashed.deletedAt,
          withDeck: trashed.withDeck,
        },
      };
    }
    return { entity, id, status: 'missing', data: null };
  }

  function makeTx(userId, device) {
    const user = userState(userId);
    const bump = () => {
      user.seq += 1;
      return user.seq;
    };

    function apply(write) {
      switch (write.type) {
        case 'insert': {
          const key = keyOf(write.entity, write.id);
          const owner = owners.get(key);
          if (owner !== undefined && owner !== userId) throw new Error('id belongs to another account');
          owners.set(key, userId);
          user.entities[write.entity].set(write.id, { data: clone(write.data), version: bump() });
          return changeOf(user, write.entity, write.id);
        }
        case 'update': {
          const live = user.entities[write.entity].get(write.id);
          Object.assign(live.data, clone(write.set));
          live.version = bump();
          return changeOf(user, write.entity, write.id);
        }
        case 'trash': {
          const key = keyOf(write.entity, write.id);
          const live = user.entities[write.entity].get(write.id);
          const previous = user.trash.get(key);
          if (previous) {
            // Never overwrite a trashed copy: the older one moves to history.
            user.history.push({
              id: deriveId(key, String(previous.version)),
              entity: write.entity,
              entityId: write.id,
              reason: 'deleted',
              deviceId: previous.deletedByDevice,
              deviceLabel: previous.deletedByLabel,
              at: previous.deletedAt,
              data: previous.data,
            });
          }
          user.entities[write.entity].delete(write.id);
          user.trash.set(key, {
            entity: write.entity,
            id: write.id,
            data: write.entity === 'quiz' ? { ...live.data, stats: quizStats(user, write.id) } : live.data,
            version: bump(),
            deletedAt: clock(),
            deletedByDevice: device.deviceId ?? null,
            deletedByLabel: device.deviceLabel ?? null,
            withDeck: Boolean(write.withDeck),
          });
          return changeOf(user, write.entity, write.id);
        }
        case 'restore': {
          const key = keyOf(write.entity, write.id);
          const trashed = user.trash.get(key);
          user.trash.delete(key);
          user.entities[write.entity].set(write.id, { data: trashed.data, version: bump() });
          return changeOf(user, write.entity, write.id);
        }
        case 'updateTrash': {
          const trashed = user.trash.get(keyOf(write.entity, write.id));
          Object.assign(trashed.data, clone(write.set));
          return null;
        }
        case 'conflict':
          user.conflicts.set(write.conflict.id, clone(write.conflict));
          return null;
        case 'history':
          user.history.push(clone(write.entry));
          return null;
        case 'reviewLog':
          if (!user.reviewLog.some((entry) => entry.id === write.entry.id)) user.reviewLog.push(clone(write.entry));
          return null;
        default:
          throw new Error(`unknown write ${write.type}`);
      }
    }

    return {
      getOpResult: (opId) => (user.ops.has(opId) ? clone(user.ops.get(opId)) : null),
      saveOpResult: (opId, stored) => {
        user.ops.set(opId, clone(stored));
      },
      getEntity: (entity, id) => entityState(userId, entity, id),
      getOpenConflict: (entity, id) => {
        for (const row of user.conflicts.values()) {
          if (row.status === 'open' && row.entity === entity && row.entityId === id) return clone(row);
        }
        return null;
      },
      getConflict: (id) => (user.conflicts.has(id) ? clone(user.conflicts.get(id)) : null),
      getDeckCards: (deckId) => {
        const live = [];
        for (const [id, card] of user.entities.card) {
          if (card.data.deckId === deckId) live.push({ id, data: clone(card.data) });
        }
        live.sort((a, b) => a.data.position - b.data.position || (a.id < b.id ? -1 : 1));
        const trashedWithDeck = [];
        for (const trashed of user.trash.values()) {
          if (trashed.entity === 'card' && trashed.withDeck && trashed.data.deckId === deckId) {
            trashedWithDeck.push({ id: trashed.id, data: clone(trashed.data) });
          }
        }
        trashedWithDeck.sort((a, b) => a.data.position - b.data.position || (a.id < b.id ? -1 : 1));
        return { live, trashedWithDeck };
      },
      countCardConflicts: (deckId) => {
        let count = 0;
        for (const row of user.conflicts.values()) {
          if (row.status !== 'open' || row.entity !== 'card') continue;
          const card = user.entities.card.get(row.entityId);
          if (card && card.data.deckId === deckId) count += 1;
        }
        return count;
      },
      getPositions: (deckId, after) => {
        let max = null;
        let next = null;
        for (const card of user.entities.card.values()) {
          if (card.data.deckId !== deckId) continue;
          const position = card.data.position;
          if (max === null || position > max) max = position;
          if (after !== null && after !== undefined && position > after && (next === null || position < next)) next = position;
        }
        return { max, next };
      },
      fileOwned: (fileId) => Boolean(fileOwned(userId, fileId)),
      apply,
      noteQuizAttempt: ({ attemptId, quizId, score, completedAt }) => {
        if (!user.attempts.has(attemptId)) {
          user.attempts.set(attemptId, { quizId, score, completedAt: new Date(completedAt).toISOString() });
          const live = user.entities.quiz.get(quizId);
          if (live) live.version = bump();
        }
        return changeOf(user, 'quiz', quizId);
      },
      getHistoryEntry: (historyId) => {
        const parsed = parseHistoryId(historyId);
        if (!parsed) return null;
        if (parsed.source === 'trash') {
          const trashed = user.trash.get(keyOf(parsed.entity, parsed.entityId));
          return trashed
            ? { id: historyId, source: 'trash', entity: trashed.entity, entityId: trashed.id, data: clone(trashed.data) }
            : null;
        }
        const entry = user.history.find((item) => item.id === parsed.id);
        return entry
          ? { id: entry.id, source: 'history', entity: entry.entity, entityId: entry.entityId, data: clone(entry.data) }
          : null;
      },
    };
  }

  return {
    /** Raw state, for tests: `_state.users.get(userId)`; `_state.snapshot(userId)` is every live item by "entity:id". */
    _state: {
      users,
      owners,
      snapshot(userId) {
        const user = userState(userId);
        const out = new Map();
        for (const entity of ['deck', 'card', 'quiz']) {
          for (const [id, live] of user.entities[entity]) {
            out.set(keyOf(entity, id), { version: live.version, data: liveData(user, entity, id) });
          }
        }
        return out;
      },
    },

    transaction(userId, device, fn) {
      const previous = queues.get(userId) || Promise.resolve();
      const run = previous.then(() => fn(makeTx(userId, device || {})));
      // The queue must keep moving after a failed transaction.
      queues.set(userId, run.then(() => undefined, () => undefined));
      return run;
    },

    isPermanentError: () => false,

    async pull(userId, cursor, limit) {
      const user = userState(userId);
      const all = [];
      for (const entity of ['deck', 'card', 'quiz']) {
        for (const [id, live] of user.entities[entity]) {
          if (live.version > cursor) all.push({ entity, id, version: live.version });
        }
      }
      for (const trashed of user.trash.values()) {
        if (trashed.version > cursor) all.push({ entity: trashed.entity, id: trashed.id, version: trashed.version });
      }
      all.sort((a, b) => a.version - b.version);
      const page = all.slice(0, limit).map(({ entity, id }) => changeOf(user, entity, id));
      const conflicts = [];
      for (const row of user.conflicts.values()) {
        if (row.status === 'open') conflicts.push({ row: clone(row), state: entityState(userId, row.entity, row.entityId) });
      }
      return {
        changes: page,
        cursor: page.length > 0 ? page[page.length - 1].version : cursor,
        hasMore: all.length > limit,
        conflicts,
      };
    },

    async listHistory(userId, { entities, entityId, limit }) {
      const user = userState(userId);
      const wanted = (entity, id) => entities.includes(entity) && (!entityId || id === entityId);
      const entries = [];
      user.history.forEach((entry, index) => {
        if (!wanted(entry.entity, entry.entityId)) return;
        entries.push({
          order: index,
          entry: {
            id: entry.id,
            entity: entry.entity,
            entityId: entry.entityId,
            section: sectionOf(entry.entity),
            reason: entry.reason,
            deviceLabel: entry.deviceLabel ?? null,
            at: entry.at,
            data: clone(entry.data),
          },
        });
      });
      for (const trashed of user.trash.values()) {
        if (!wanted(trashed.entity, trashed.id)) continue;
        entries.push({
          order: Number.MAX_SAFE_INTEGER - 1e9 + trashed.version,
          entry: {
            id: trashHistoryId(trashed.entity, trashed.id),
            entity: trashed.entity,
            entityId: trashed.id,
            section: sectionOf(trashed.entity),
            reason: 'deleted',
            deviceLabel: trashed.deletedByLabel ?? null,
            at: trashed.deletedAt,
            data: clone(trashed.data),
          },
        });
      }
      entries.sort((a, b) => (a.entry.at < b.entry.at ? 1 : a.entry.at > b.entry.at ? -1 : b.order - a.order));
      return entries.slice(0, limit).map((item) => item.entry);
    },
  };
}
