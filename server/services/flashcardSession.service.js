import { createHash } from 'node:crypto';
import { query } from '../db/index.js';
import { getDb } from '../config/services.config.js';
import { clearDashboardCache } from '../middleware/cache.middleware.js';
import activityTrackingService from './activityTracking.service.js';
import logger from '../utils/serverLogger.js';
import { StudyError, isUnavailable, isUuid } from '../utils/studyErrors.js';

const MAX_CARDS_PER_SESSION = 2000;
const INVALID = () => new StudyError(400, 'INVALID_FLASHCARD_COMPLETION', 'Invalid flashcard completion payload');

function normalize({ userId, completionId, deckId, cardIds, correctAnswers, startTime, endTime, sessionData }) {
  const start = new Date(startTime || Date.now() - 5 * 60 * 1000);
  const end = new Date(endTime || Date.now());
  if (
    !userId
    || !deckId || typeof deckId !== 'string'
    || (completionId !== undefined && completionId !== null && (typeof completionId !== 'string' || !completionId || completionId.length > 120))
    || !Array.isArray(cardIds) || cardIds.length === 0 || cardIds.length > MAX_CARDS_PER_SESSION
    || cardIds.some((id) => typeof id !== 'string')
    || !Number.isInteger(correctAnswers) || correctAnswers < 0 || correctAnswers > cardIds.length
    || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start
    || (sessionData !== undefined && sessionData !== null && typeof sessionData !== 'object')
  ) {
    throw INVALID();
  }
  // A card shown twice in one session (answered "again") is still one card reviewed.
  const uniqueCardIds = [...new Set(cardIds)];
  return {
    userId,
    deckId,
    uniqueCardIds,
    correctAnswers,
    start,
    end,
    sessionData: sessionData || {},
    // Clients that predate completion ids still get replay protection: the
    // same deck, times and cards always derive the same id.
    completionId: completionId || createHash('sha256')
      .update(`${userId}:${deckId}:${start.toISOString()}:${end.toISOString()}:${[...uniqueCardIds].sort().join(',')}`)
      .digest('hex'),
  };
}

async function cardsStillInDeck(deckId, cardIds) {
  const candidates = cardIds.filter(isUuid);
  if (candidates.length === 0) return [];
  const { rows } = await query('SELECT id FROM flashcards WHERE deck_id = $1 AND id = ANY($2::uuid[])', [deckId, candidates]);
  const present = new Set(rows.map((row) => row.id));
  return candidates.filter((id) => present.has(id));
}

/**
 * Record a completed flashcard study session exactly once per `completionId`.
 *
 * The session row, the activity entry, the daily-goal progress and the XP are
 * written together by the `complete_flashcard_session` SQL function, so a
 * repeated or concurrent call with the same id changes nothing and returns
 * `duplicate: true`. Cards that were deleted since the session was studied
 * (for example on another device) are left out instead of failing the call.
 *
 * @returns {Promise<{ duplicate: boolean, session: object }>}
 * @throws {StudyError} 400 invalid payload / no reviewed card is in the deck, 404 deck not found
 */
export async function completeFlashcardSession(input) {
  const { userId, deckId, uniqueCardIds, correctAnswers, start, end, sessionData, completionId } = normalize(input || {});

  // Replays are answered before anything else is checked: the deck or its
  // cards may have been deleted since the session was first recorded.
  const replay = await query(
    `SELECT id FROM user_study_sessions
      WHERE user_id = $1 AND session_type = 'flashcard' AND metadata->>'completionId' = $2
      LIMIT 1`,
    [userId, completionId],
  );
  if (replay.rows[0]) return { duplicate: true, session: { id: replay.rows[0].id, deckId, completionId } };

  const deck = isUuid(deckId)
    ? await query('SELECT id, name FROM flashcard_decks WHERE id = $1 AND user_id = $2', [deckId, userId])
    : { rows: [] };
  if (!deck.rows[0]) throw new StudyError(404, 'DECK_NOT_FOUND', 'Deck not found');

  let verifiedIds = [];
  let verifiedCorrect = 0;
  let row = null;
  // A card can disappear between the check and the SQL function's own check;
  // one more pass with the reduced list settles it.
  for (let pass = 0; pass < 2 && !row; pass += 1) {
    verifiedIds = await cardsStillInDeck(deckId, uniqueCardIds);
    if (verifiedIds.length === 0) {
      throw new StudyError(400, 'CARDS_NOT_IN_DECK', 'Reviewed cards do not belong to this deck');
    }
    verifiedCorrect = Math.min(correctAnswers, verifiedIds.length);
    try {
      const result = await query(
        `SELECT duplicate, session_id, points_earned
           FROM complete_flashcard_session($1, $2, $3::uuid[], $4, $5, $6, $7, $8::jsonb)`,
        [userId, deckId, verifiedIds, verifiedCorrect, start.toISOString(), end.toISOString(), completionId, JSON.stringify(sessionData)],
      );
      row = result.rows[0] || {};
    } catch (error) {
      if (isUnavailable(error)) throw error;
      if (error.code === 'P0002') throw new StudyError(404, 'DECK_NOT_FOUND', 'Deck not found');
      if (error.code === '22023') {
        if (pass === 0) continue;
        throw INVALID();
      }
      logger.error('Flashcards', 'Failed to record flashcard session:', error);
      throw new StudyError(503, 'SESSION_TRACKING_FAILED', 'Failed to record flashcard session', undefined, { cause: error });
    }
  }

  if (row.duplicate) return { duplicate: true, session: { id: row.session_id, deckId, completionId } };
  if (!row.session_id) {
    throw new StudyError(503, 'SESSION_TRACKING_FAILED', 'Failed to record flashcard session');
  }

  const totalCards = verifiedIds.length;
  const score = Math.round((verifiedCorrect / totalCards) * 100);
  const durationMinutes = Math.round((end - start) / (1000 * 60));

  // Badges and the dashboard cache are refreshed after the commit; neither may
  // turn a recorded session into an error.
  try {
    await activityTrackingService.checkAndUnlockAchievements(getDb(), userId, 'flashcard', score, totalCards);
  } catch (achievementError) {
    logger.error('Flashcards', 'Failed to refresh flashcard achievements:', achievementError);
  }
  await clearDashboardCache(userId).catch((error) => logger.error('Flashcards', 'Failed to clear dashboard cache:', error));

  return {
    duplicate: false,
    session: {
      id: row.session_id,
      deckId,
      completionId,
      totalCards,
      correctAnswers: verifiedCorrect,
      score,
      duration: durationMinutes,
      averageTimePerCard: Math.round((durationMinutes * 60) / totalCards), // seconds
      pointsEarned: row.points_earned ?? 0,
      skippedCards: uniqueCardIds.length - totalCards,
    },
  };
}
