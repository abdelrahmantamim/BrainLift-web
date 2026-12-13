import { withTransaction } from '../db/index.js';
import { getDb } from '../config/services.config.js';
import { clearDashboardCache } from '../middleware/cache.middleware.js';
import activityTrackingService, { awardXpOnce, XP_AWARDS } from './activityTracking.service.js';
import logger from '../utils/serverLogger.js';
import { StudyError, isUuid } from '../utils/studyErrors.js';

const MAX_ANSWERS = 500;
const MAX_TIME_SPENT_SECONDS = 7 * 24 * 60 * 60;
const INVALID = (message = 'Invalid quiz attempt payload') => new StudyError(400, 'INVALID_QUIZ_ATTEMPT', message);

function normalize({ userId, attemptId, quizId, score, totalQuestions, answers, timeSpent, startTime, endTime }) {
  if (!userId) throw INVALID();
  if (!isUuid(attemptId)) throw INVALID('attemptId must be a UUID');
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) throw INVALID('score must be between 0 and 100');
  if (!Number.isInteger(totalQuestions) || totalQuestions < 1 || totalQuestions > MAX_ANSWERS) throw INVALID('totalQuestions is out of range');
  if (answers !== undefined && answers !== null && (!Array.isArray(answers) || answers.length > MAX_ANSWERS)) throw INVALID('answers must be a list');
  if (timeSpent !== undefined && timeSpent !== null
    && (typeof timeSpent !== 'number' || !Number.isFinite(timeSpent) || timeSpent < 0 || timeSpent > MAX_TIME_SPENT_SECONDS)) {
    throw INVALID('timeSpent is out of range');
  }
  const seconds = Math.round(timeSpent || 0);
  const end = endTime ? new Date(endTime) : new Date();
  const start = startTime ? new Date(startTime) : new Date(end.getTime() - seconds * 1000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) throw INVALID('startTime / endTime are not valid');
  return { userId, attemptId, quizId, claimedScore: score, claimedTotal: totalQuestions, answers: answers || [], seconds, start, end };
}

function selectedOptionOf(answer) {
  for (const key of ['selectedOption', 'selectedAnswer', 'selectedIndex']) {
    if (Number.isInteger(answer[key])) return answer[key];
  }
  return null;
}

/**
 * Work out the score of an attempt from the stored quiz instead of trusting
 * the number the client sent.
 *
 * Answers are checkable when they name the question they belong to
 * (`{ questionId, selectedOption }`) or when there is exactly one entry per
 * stored question, in order, holding the chosen option index. Questions that
 * were not answered count as wrong; answers to questions that are no longer in
 * the quiz are ignored. When nothing can be checked the client's percentage is
 * kept and the result is marked `verified: false`.
 */
export function scoreQuizAttempt(storedQuestions, answers, claimed) {
  const questions = Array.isArray(storedQuestions) ? storedQuestions : [];
  const list = Array.isArray(answers) ? answers : [];
  const total = questions.length;

  if (total > 0 && list.length > 0) {
    const correctByQuestion = new Map(questions.map((question, index) => [
      String(question?.id ?? index + 1),
      Number(question?.correctAnswer),
    ]));

    const objectAnswers = list.filter((answer) => answer && typeof answer === 'object' && !Array.isArray(answer)
      && answer.questionId !== undefined && answer.questionId !== null);
    if (objectAnswers.length > 0) {
      const seen = new Set();
      let correct = 0;
      const checked = list.map((answer) => {
        if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return answer;
        const questionId = String(answer.questionId ?? '');
        if (!correctByQuestion.has(questionId) || seen.has(questionId)) return answer;
        seen.add(questionId);
        const isCorrect = selectedOptionOf(answer) === correctByQuestion.get(questionId);
        if (isCorrect) correct += 1;
        return { ...answer, isCorrect };
      });
      if (seen.size > 0) {
        return { verified: true, score: Math.round((correct / total) * 100), totalQuestions: total, correctAnswers: correct, answers: checked };
      }
    } else if (list.length === total && list.every((answer) => answer === null || Number.isInteger(answer))) {
      const correct = list.filter((answer, index) => answer === Number(questions[index]?.correctAnswer)).length;
      return { verified: true, score: Math.round((correct / total) * 100), totalQuestions: total, correctAnswers: correct, answers: list };
    }
  }

  const score = Math.round(claimed.score);
  const totalQuestions = total || claimed.totalQuestions;
  return { verified: false, score, totalQuestions, correctAnswers: Math.round((score / 100) * totalQuestions), answers: list };
}

/**
 * Record a finished quiz attempt exactly once per `attemptId`.
 *
 * The attempt row (primary key = the id the device generated), the study
 * session, the activity entry, the daily-goal progress and the XP are written
 * in one transaction, so a repeated or concurrent call with the same id
 * changes nothing and returns `duplicate: true`.
 *
 * @returns {Promise<{ duplicate: boolean, attemptId: string, score?: number, totalQuestions?: number, correctAnswers?: number, xpAwarded?: number }>}
 * @throws {StudyError} 400 invalid payload, 404 quiz not found (or not the user's), 409 attempt id used elsewhere
 */
export async function recordQuizAttempt(input) {
  const { userId, attemptId, quizId, claimedScore, claimedTotal, answers, seconds, start, end } = normalize(input || {});

  const outcome = await withTransaction(async (client) => {
    const sameAttempt = async () => {
      const existing = await client.query('SELECT user_id, quiz_id FROM quiz_attempts WHERE id = $1', [attemptId]);
      const found = existing.rows[0];
      if (!found) return null;
      if (String(found.user_id) !== String(userId) || String(found.quiz_id) !== String(quizId)) {
        throw new StudyError(409, 'ATTEMPT_ID_CONFLICT', 'This attempt id is already in use');
      }
      return { duplicate: true, attemptId };
    };

    const replay = await sameAttempt();
    if (replay) return replay;

    const quizResult = isUuid(quizId)
      ? await client.query('SELECT id, title, difficulty, questions FROM quizzes WHERE id = $1 AND user_id = $2', [quizId, userId])
      : { rows: [] };
    const quiz = quizResult.rows[0];
    if (!quiz) throw new StudyError(404, 'QUIZ_NOT_FOUND', 'Quiz not found');

    const result = scoreQuizAttempt(quiz.questions, answers, { score: claimedScore, totalQuestions: claimedTotal });

    const inserted = await client.query(
      `INSERT INTO quiz_attempts (id, quiz_id, user_id, score, total_questions, answers, time_spent, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [attemptId, quizId, userId, result.score, result.totalQuestions, JSON.stringify(result.answers), seconds, end.toISOString()],
    );
    if (inserted.rowCount === 0) {
      // A concurrent request with the same id committed while this one waited.
      return (await sameAttempt()) || { duplicate: true, attemptId };
    }

    const title = quiz.title || 'Quiz';
    const difficulty = quiz.difficulty || 'medium';
    const durationMinutes = Math.round((end - start) / 1000 / 60);
    const points = activityTrackingService.calculatePointsEarned('quiz', result.score, result.totalQuestions, durationMinutes);
    const details = { quizId, attemptId, timeSpent: seconds, difficulty, scoreVerified: result.verified };

    const session = await client.query(
      `INSERT INTO user_study_sessions
         (user_id, session_type, content_id, content_title, start_time, end_time, duration_minutes, score, questions_answered, correct_answers, metadata)
       VALUES ($1, 'quiz', $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       RETURNING id`,
      [userId, quizId, title, start.toISOString(), end.toISOString(), durationMinutes, result.score, result.totalQuestions, result.correctAnswers, JSON.stringify(details)],
    );
    const sessionId = session.rows[0].id;

    await client.query(
      `INSERT INTO user_recent_activities (user_id, activity_type, title, description, icon, points_earned, metadata)
       VALUES ($1, 'quiz_completed', $2, $3, 'trophy', $4, $5::jsonb)`,
      [
        userId,
        title,
        `Scored ${result.score}% on ${result.totalQuestions} questions`,
        points,
        JSON.stringify({ ...details, score: result.score, questionsAnswered: result.totalQuestions, correctAnswers: result.correctAnswers, duration: durationMinutes, sessionId }),
      ],
    );

    await client.query(
      `INSERT INTO user_daily_goals
         (user_id, goal_date, quiz_goal, flashcard_goal, chat_goal, file_goal, study_time_goal, quiz_completed, study_time_minutes)
       VALUES ($1, ($2::timestamptz AT TIME ZONE 'UTC')::date, 1, 1, 1, 0, 0, 1, $3)
       ON CONFLICT (user_id, goal_date) DO UPDATE SET
         quiz_completed = COALESCE(user_daily_goals.quiz_completed, 0) + 1,
         study_time_minutes = COALESCE(user_daily_goals.study_time_minutes, 0) + $3,
         is_completed = (COALESCE(user_daily_goals.quiz_completed, 0) + 1 >= COALESCE(user_daily_goals.quiz_goal, 1)
           AND COALESCE(user_daily_goals.flashcards_reviewed, 0) >= COALESCE(user_daily_goals.flashcard_goal, 1)
           AND COALESCE(user_daily_goals.chat_sessions, 0) >= COALESCE(user_daily_goals.chat_goal, 1)),
         updated_at = now()`,
      [userId, end.toISOString(), Math.max(durationMinutes, 0)],
    );

    // The daily-stats table is a rebuildable summary: failing to refresh it
    // must not undo the attempt.
    await client.query('SAVEPOINT quiz_daily_stats');
    try {
      await client.query('SELECT update_user_daily_stats($1)', [userId]);
      await client.query('RELEASE SAVEPOINT quiz_daily_stats');
    } catch (statsError) {
      await client.query('ROLLBACK TO SAVEPOINT quiz_daily_stats');
      logger.error('Quiz', 'Failed to refresh daily stats after a quiz attempt:', statsError?.message);
    }

    let xpAwarded = 0;
    const base = await awardXpOnce({
      userId,
      amount: points,
      reason: activityTrackingService.getXPReason('quiz', result.score),
      sourceType: 'quiz',
      sourceId: attemptId,
      metadata: { sessionType: 'quiz', score: result.score, attemptId, sessionId },
    }, client);
    xpAwarded += base.amount;
    if (result.score === 100) {
      const bonus = await awardXpOnce({
        userId,
        amount: XP_AWARDS.perfect_quiz,
        reason: 'Perfect quiz score bonus!',
        sourceType: 'perfect_quiz',
        sourceId: attemptId,
        metadata: { sessionType: 'quiz', score: result.score, attemptId, sessionId },
      }, client);
      xpAwarded += bonus.amount;
    }

    return {
      duplicate: false,
      attemptId,
      score: result.score,
      totalQuestions: result.totalQuestions,
      correctAnswers: result.correctAnswers,
      scoreVerified: result.verified,
      xpAwarded,
    };
  });

  if (!outcome.duplicate) {
    try {
      await activityTrackingService.checkAndUnlockAchievements(getDb(), userId, 'quiz', outcome.score, outcome.totalQuestions);
    } catch (achievementError) {
      logger.error('Quiz', 'Failed to refresh quiz achievements:', achievementError);
    }
    await clearDashboardCache(userId).catch((error) => logger.error('Quiz', 'Failed to clear dashboard cache:', error));
  }
  return outcome;
}
