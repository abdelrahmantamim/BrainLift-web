/**
 * The sync service the server runs: the PostgreSQL store, and the two
 * services that record a finished flashcard session or quiz attempt (and
 * award XP for it) exactly once.
 */
import { createSyncService } from './engine.js';
import { createPgStore } from './pgStore.js';
import { completeFlashcardSession } from '../services/flashcardSession.service.js';
import { recordQuizAttempt } from '../services/quizAttempt.service.js';

export { SyncError, MAX_OPS_PER_PUSH, MAX_PULL_LIMIT } from './engine.js';

/** @param {{ store?: object, effects?: object }} [options]  overridable for tests */
export function createServerSyncService({ store = createPgStore(), effects } = {}) {
  return createSyncService({
    store,
    effects: effects || { completeFlashcardSession, recordQuizAttempt },
  });
}
