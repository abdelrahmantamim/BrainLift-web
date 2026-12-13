/**
 * A small reference implementation of a syncing device (docs/OFFLINE_SYNC.md §2),
 * used by the randomized simulator. It is deliberately the simplest thing that
 * follows the specification:
 *
 *   durable   server copies (with versions and tombstones), the pull cursor,
 *             the ordered outbox, open conflicts, the "needs attention" list
 *   volatile  the local view = server copies + every outbox op applied on top
 *
 * A "crash" throws the volatile part away and rebuilds it from the durable
 * part, exactly as reopening the browser does.
 */
import { COPY_FIELDS, clone } from '../../sync/mergeCore.js';

const keyOf = (entity, id) => `${entity}:${id}`;
const REMOVE_FROM_OUTBOX = new Set(['applied', 'merged', 'noop', 'conflict']);

function isLater(a, b) {
  return !b || Date.parse(a) > Date.parse(b);
}

function applyLocal(view, op) {
  const key = op.entity ? keyOf(op.entity, op.id) : null;
  switch (op.kind) {
    case 'put':
      view.set(key, { ...(view.get(key) || {}), ...clone(op.patch) });
      break;
    case 'patch':
      if (view.has(key)) Object.assign(view.get(key), clone(op.patch));
      break;
    case 'delete':
      view.delete(key);
      if (op.entity === 'deck') {
        for (const [otherKey, data] of [...view]) {
          if (otherKey.startsWith('card:') && data.deckId === op.id) view.delete(otherKey);
        }
      }
      break;
    case 'review': {
      const card = view.get(keyOf('card', op.id));
      if (card && isLater(op.at, card.lastReviewed)) Object.assign(card, clone(op.schedule), { lastReviewed: op.at });
      break;
    }
    default:
      break; // events and resolutions do not change the local view of an item
  }
}

export function createDevice({ deviceId, deviceLabel }) {
  const durable = {
    server: new Map(), // key → { entity, id, version, deleted, data }
    cursor: 0,
    outbox: [],
    conflicts: [],
    attention: [],
    removed: [], // what this device deleted, so it can undo
  };
  let view = new Map();

  function rebuild() {
    view = new Map();
    for (const [key, record] of durable.server) {
      if (!record.deleted) view.set(key, clone(record.data));
    }
    for (const op of durable.outbox) applyLocal(view, op);
  }

  function enqueue(op) {
    durable.outbox.push(op);
    applyLocal(view, op);
    return op;
  }

  function acceptChange(change) {
    const key = keyOf(change.entity, change.id);
    const known = durable.server.get(key);
    // Results of a push and pages of a pull can arrive in any order; a copy is
    // only ever replaced by a newer one.
    if (known && known.version >= change.version) return;
    durable.server.set(key, clone(change));
  }

  const list = (entity) => [...view]
    .filter(([key]) => key.startsWith(`${entity}:`))
    .map(([key, data]) => ({ id: key.slice(entity.length + 1), data }));

  return {
    deviceId,
    deviceLabel,
    durable,
    get: (entity, id) => view.get(keyOf(entity, id)) || null,
    list,
    cardsOf: (deckId) => list('card')
      .filter((card) => card.data.deckId === deckId)
      .sort((a, b) => a.data.position - b.data.position || (a.id < b.id ? -1 : 1)),

    put(opId, entity, id, data, at) {
      return enqueue({ opId, kind: 'put', entity, id, patch: clone(data), at });
    },

    /** A patch carries, for each changed field, the value this device saw before the change. */
    patch(opId, entity, id, patch, at) {
      const current = view.get(keyOf(entity, id));
      if (!current) return null;
      const base = {};
      for (const field of Object.keys(patch)) base[field] = clone(current[field] ?? null);
      return enqueue({ opId, kind: 'patch', entity, id, patch: clone(patch), base, at });
    },

    /** A delete carries every content field the device saw (and, for a deck, its cards). */
    remove(opId, entity, id, at) {
      const current = view.get(keyOf(entity, id));
      if (!current) return null;
      const base = {};
      for (const field of COPY_FIELDS[entity]) base[field] = clone(current[field] ?? null);
      const cards = entity === 'deck' ? this.cardsOf(id) : [];
      if (entity === 'deck') {
        base.cards = {};
        for (const card of cards) base.cards[card.id] = { question: card.data.question, answer: card.data.answer };
      }
      durable.removed.push({ entity, id, data: clone(current), cards: clone(cards) });
      return enqueue({ opId, kind: 'delete', entity, id, base, at });
    },

    review(opId, cardId, quality, at, schedule) {
      if (!view.has(keyOf('card', cardId))) return null;
      return enqueue({ opId, kind: 'review', id: cardId, quality, at, schedule });
    },

    event(op) {
      return enqueue(op);
    },

    resolve(opId, conflictId, choice, at) {
      return enqueue({ opId, kind: 'resolve', conflictId, choice, at });
    },

    takeBatch(max = 100) {
      if (durable.outbox.length === 0) return null;
      return { deviceId, deviceLabel, ops: clone(durable.outbox.slice(0, max)) };
    },

    /** Returns the ops that left the outbox, with the status the server gave each. */
    handlePushResponse(response) {
      const settled = [];
      for (const result of response.results) {
        const index = durable.outbox.findIndex((op) => op.opId === result.opId);
        if (index < 0) continue;
        const status = result.status === 'duplicate' ? result.originalStatus : result.status;
        const [op] = durable.outbox.splice(index, 1);
        if (REMOVE_FROM_OUTBOX.has(status)) {
          settled.push({ op, status, result });
        } else {
          // rejected: kept on the device, never dropped
          durable.attention.push({ op, error: result.error });
          settled.push({ op, status: 'rejected', result });
        }
        if (result.record) acceptChange(result.record);
        for (const record of result.records || []) acceptChange(record);
      }
      rebuild();
      return settled;
    },

    handlePull(response) {
      for (const change of response.changes) acceptChange(change);
      durable.cursor = response.cursor;
      durable.conflicts = clone(response.conflicts);
      rebuild();
    },

    crash() {
      rebuild();
    },

    /** The device's copy of what the server holds: live items only. */
    serverCopies() {
      const out = new Map();
      for (const [key, record] of durable.server) {
        if (!record.deleted) out.set(key, { version: record.version, data: record.data });
      }
      return out;
    },
  };
}
