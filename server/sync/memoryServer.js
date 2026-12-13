/**
 * A complete sync server in memory, speaking the wire format of
 * docs/OFFLINE_SYNC.md §4. It runs the same service and the same merge core
 * as the real server; only the storage differs. Dependency-free ESM, so the
 * browser engine's tests can import it directly.
 *
 *   const server = createMemorySyncServer();
 *   await server.push(userId, { deviceId, deviceLabel, ops });
 *   await server.pull(userId, { cursor, limit });
 *   await server.history(userId, { section: 'flashcards' });
 *   await server.restore(userId, historyId);
 */
import { createSyncService } from './engine.js';
import { createMemoryStore } from './memoryStore.js';

/**
 * @param {object} [options]
 * @param {{ completeFlashcardSession?: Function, recordQuizAttempt?: Function }} [options.effects]
 *        replacements for the two XP-awarding services. By default each event is
 *        simply recorded once, in `_state.effects`.
 * @param {() => string} [options.now]    ISO timestamp source
 * @param {() => string} [options.newId]  UUID source for items restored from history
 * @param {(userId: string, fileId: string) => boolean} [options.fileOwned]
 */
export function createMemorySyncServer({ effects, now, newId, fileOwned } = {}) {
  const store = createMemoryStore({ fileOwned, now });
  const recorded = { sessions: [], attempts: [] };
  const seen = new Set();

  const once = (kind, id, userId, payload, list) => {
    const key = `${kind}:${userId}:${id}`;
    if (seen.has(key)) return true;
    seen.add(key);
    list.push({ ...payload });
    return false;
  };

  const defaults = {
    async completeFlashcardSession(args) {
      const duplicate = once('session', args.completionId, args.userId, args, recorded.sessions);
      return { duplicate, session: { id: args.completionId, deckId: args.deckId, completionId: args.completionId } };
    },
    async recordQuizAttempt(args) {
      const duplicate = once('attempt', args.attemptId, args.userId, args, recorded.attempts);
      return { duplicate, attemptId: args.attemptId };
    },
  };

  const service = createSyncService({ store, effects: { ...defaults, ...(effects || {}) }, now, newId });

  return {
    push: (userId, body) => service.push(userId, body),
    pull: (userId, query) => service.pull(userId, query),
    history: (userId, query) => service.history(userId, query),
    restore: (userId, historyId) => service.restore(userId, historyId),
    /** Test access: `_state.users.get(userId)` is the raw per-user state; `_state.effects` what the default effects recorded. */
    _state: { ...store._state, effects: recorded },
  };
}
