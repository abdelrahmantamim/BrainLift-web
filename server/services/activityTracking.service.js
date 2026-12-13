import { getDb } from '../config/services.config.js';
import { withTransaction } from '../db/index.js';
import logger from '../utils/serverLogger.js';
import { clearDashboardCache } from '../middleware/cache.middleware.js';
import { StudyError, isUuid } from '../utils/studyErrors.js';

/**
 * Fixed XP amounts. Clients never choose an amount: every award is looked up
 * here (or computed by the server from a recorded quiz / flashcard session).
 */
export const XP_AWARDS = Object.freeze({
  perfect_quiz: 100,
  daily_login: 10,
  daily_quests: 50,
  signup_bonus: 10,
  streak_bonus_7: 50,
  streak_bonus_30: 150,
  streak_bonus_100: 500,
  file_study: 5,
});

/** Activities the server records itself when they happen; a client report of one adds nothing. */
export const SERVER_RECORDED_ACTIVITIES = Object.freeze(['quiz', 'flashcard', 'chat', 'file_upload']);
/** Activities only the client can observe. */
export const CLIENT_REPORTED_ACTIVITIES = Object.freeze(['file_study']);

const MAX_CLIENT_SESSION_MINUTES = 240;

async function awardXpOnceWithin(client, { userId, amount, reason, sourceType, sourceId, metadata = {} }) {
  if (sourceId === undefined || sourceId === null || sourceId === '') {
    throw new Error('awardXpOnce needs a sourceId: it is what makes the award happen once');
  }
  // award_xp() grants a reward once per (user, source type, source id).
  // Holding the profile row first makes "did this call add XP?" exact.
  const before = await client.query('SELECT total_xp FROM profiles WHERE id = $1 FOR UPDATE', [userId]);
  if (!before.rows[0]) return { awarded: false, amount: 0, totalXP: 0, level: 1, levelName: null, levelChanged: false };
  const previousTotal = before.rows[0].total_xp || 0;
  const { rows } = await client.query(
    `SELECT * FROM award_xp(p_user_id => $1, p_amount => $2, p_reason => $3,
                            p_source_type => $4, p_source_id => $5, p_metadata => $6)`,
    [userId, amount, reason, sourceType, String(sourceId), JSON.stringify(metadata || {})],
  );
  const row = rows[0] || {};
  const totalXP = row.new_total_xp ?? previousTotal;
  const awarded = totalXP > previousTotal;
  return {
    awarded,
    amount: awarded ? totalXP - previousTotal : 0,
    totalXP,
    level: row.new_level ?? 1,
    levelName: row.new_level_name ?? null,
    levelChanged: Boolean(row.level_changed),
  };
}

/**
 * Award XP at most once per `(userId, sourceType, sourceId)`.
 * Pass the `client` of an open transaction to make the award part of it.
 * @returns {Promise<{ awarded: boolean, amount: number, totalXP: number, level: number, levelName: string|null, levelChanged: boolean }>}
 */
export async function awardXpOnce(award, client = null) {
  if (client) return awardXpOnceWithin(client, award);
  return withTransaction((transaction) => awardXpOnceWithin(transaction, award));
}

/**
 * Activity Tracking Service
 * Centralized service for tracking user activities across the application
 */
class ActivityTrackingService {
  
  /**
   * Track user activity and update all related tracking tables
   * @param {string} userId - User ID
   * @param {Object} activityData - Activity data
   * @param {string} activityData.sessionType - Type of session: 'quiz', 'flashcard', 'chat', 'file_upload', 'file_study'
   * @param {string} [activityData.contentId] - ID of the content (quiz, deck, conversation, file)
   * @param {string} [activityData.contentTitle] - Title of the content
   * @param {string} [activityData.startTime] - ISO string of start time
   * @param {string} [activityData.endTime] - ISO string of end time
   * @param {number} [activityData.score] - Score percentage (0-100)
   * @param {number} [activityData.questionsAnswered] - Number of questions answered
   * @param {number} [activityData.correctAnswers] - Number of correct answers
   * @param {Object} [activityData.metadata] - Additional metadata
   * @returns {Promise<Object>} Session data
   */
  async trackActivity(userId, activityData) {
    const db = getDb();
    const {
      sessionType,
      contentId,
      contentTitle,
      startTime,
      endTime,
      score,
      questionsAnswered,
      correctAnswers,
      metadata = {}
    } = activityData;
    
    try {
      // Calculate duration if both times provided
      const durationMinutes = endTime && startTime 
        ? Math.round((new Date(endTime) - new Date(startTime)) / 1000 / 60)
        : null;
      
      // Insert study session record
      const { data: session, error: sessionError } = await db
        .from('user_study_sessions')
        .insert({
          user_id: userId,
          session_type: sessionType,
          content_id: contentId,
          content_title: contentTitle,
          start_time: startTime || new Date().toISOString(),
          end_time: endTime,
          duration_minutes: durationMinutes,
          score,
          questions_answered: questionsAnswered,
          correct_answers: correctAnswers,
          metadata
        })
        .select('id')
        .single();
      
      if (sessionError) {
        logger.error('ActivityTracking', 'Error tracking study session:', JSON.stringify(sessionError, null, 2));
        logger.error('ActivityTracking', 'Session data attempted:', {
          user_id: userId,
          session_type: sessionType,
          content_id: contentId,
          content_title: contentTitle,
          duration_minutes: durationMinutes
        });
        throw sessionError;
      }
      
      // Add to recent activities
      const activityTitle = this.getActivityTitle(sessionType, contentTitle, score, questionsAnswered);
      const activityDescription = this.getActivityDescription(sessionType, score, questionsAnswered, durationMinutes);
      const pointsEarned = this.calculatePointsEarned(sessionType, score, questionsAnswered, durationMinutes);
      
      await db
        .from('user_recent_activities')
        .insert({
          user_id: userId,
          activity_type: this.getActivityType(sessionType),
          title: activityTitle,
          description: activityDescription,
          icon: this.getActivityIcon(sessionType),
          points_earned: pointsEarned,
          metadata: {
            ...metadata,
            score,
            questionsAnswered,
            correctAnswers,
            duration: durationMinutes,
            sessionId: session.id
          }
        });
      
      // Update daily goals progress
      await this.updateDailyGoalsProgress(db, userId, sessionType, questionsAnswered, durationMinutes);
      
      // Update daily stats using the database function
      await db.rpc('update_user_daily_stats', { p_user_id: userId });
      
      // Check for achievements
      await this.checkAndUnlockAchievements(db, userId, sessionType, score, questionsAnswered);

      // Award XP based on activity
      await this.awardActivityXP(db, userId, sessionType, pointsEarned, score, session.id);

      logger.info('ActivityTracking', `Successfully tracked ${sessionType} activity for user ${userId}`);
      
      // Invalidate dashboard cache for this user to force fresh data
      try {
        await clearDashboardCache(userId);
        logger.info('ActivityTracking', `Cleared dashboard cache for user ${userId}`);
      } catch (cacheError) {
        logger.error('ActivityTracking', 'Failed to clear cache:', cacheError);
        // Continue even if cache clear fails
      }
      
      return {
        ...session,
        pointsEarned,
        activityTitle,
        activityDescription
      };
      
    } catch (error) {
      logger.error('ActivityTracking', 'Error in trackActivity:', JSON.stringify(error, null, 2));
      logger.error('ActivityTracking', 'Error message:', error?.message);
      logger.error('ActivityTracking', 'Error stack:', error?.stack);
      throw error;
    }
  }
  
  /**
   * Update daily goals progress based on activity
   */
  async updateDailyGoalsProgress(db, userId, sessionType, questionsAnswered, duration) {
    const today = new Date().toISOString().split('T')[0];
    
    try {
      // Get or create today's goals
      const { data: goals, error } = await db
        .from('user_daily_goals')
        .select('*')
        .eq('user_id', userId)
        .eq('goal_date', today)
        .single();
      
      if (error && error.code !== 'PGRST116') { // PGRST116 = no rows returned
        logger.error('ActivityTracking', 'Error fetching daily goals:', error);
        return;
      }
      
      // Create default goals if none exist - simplified to just 3 goals
      if (!goals) {
        await db
          .from('user_daily_goals')
          .insert({
            user_id: userId,
            goal_date: today,
            quiz_goal: 1,
            flashcard_goal: 1,  // Changed to 1 - any flashcard review counts
            chat_goal: 1,
            file_goal: 0,  // Disabled
            study_time_goal: 0  // Disabled
          });
        return;
      }
      
      // Update progress based on activity type
      const updates = {};
      
      switch (sessionType) {
        case 'quiz':
          updates.quiz_completed = (goals.quiz_completed || 0) + 1;
          break;
        case 'flashcard':
          updates.flashcards_reviewed = (goals.flashcards_reviewed || 0) + (questionsAnswered || 0);
          break;
        case 'chat':
          updates.chat_sessions = (goals.chat_sessions || 0) + 1;
          break;
        case 'file_upload':
          updates.files_uploaded = (goals.files_uploaded || 0) + 1;
          break;
      }
      
      if (duration) {
        updates.study_time_minutes = (goals.study_time_minutes || 0) + duration;
      }
      
      // Check if goals are completed - only check the 3 active goals
      const isCompleted = 
        (updates.quiz_completed || goals.quiz_completed || 0) >= (goals.quiz_goal || 1) &&
        (updates.flashcards_reviewed || goals.flashcards_reviewed || 0) >= (goals.flashcard_goal || 1) &&
        (updates.chat_sessions || goals.chat_sessions || 0) >= (goals.chat_goal || 1);
      
      if (isCompleted && !goals.is_completed) {
        updates.is_completed = true;
        // Streak will be calculated by the database function when needed
        logger.info('ActivityTracking', `Daily goals completed for user ${userId} on ${today}`);
      }
      
      updates.updated_at = new Date().toISOString();
      
      await db
        .from('user_daily_goals')
        .update(updates)
        .eq('user_id', userId)
        .eq('goal_date', today);
        
    } catch (error) {
      logger.error('ActivityTracking', 'Error updating daily goals:', error);
    }
  }
  
  /**
   * Check and unlock achievements based on activity
   */
  async checkAndUnlockAchievements(db, userId, sessionType, score, questionsAnswered) {
    try {
      const achievements = [];
      
      // First-time achievements
      const { data: existingAchievements } = await db
        .from('user_achievements')
        .select('achievement_key')
        .eq('user_id', userId);
      
      const achievementKeys = new Set(existingAchievements?.map(a => a.achievement_key) || []);
      
      // First quiz completion
      if (sessionType === 'quiz' && !achievementKeys.has('first_quiz')) {
        achievements.push({
          achievement_type: 'milestone',
          achievement_key: 'first_quiz',
          achievement_name: 'Quiz Master',
          achievement_description: 'Completed your first quiz!',
          icon: 'trophy',
          points_awarded: 50
        });
      }
      
      // Perfect score achievement
      if (sessionType === 'quiz' && score === 100 && !achievementKeys.has('perfect_score')) {
        achievements.push({
          achievement_type: 'score',
          achievement_key: 'perfect_score',
          achievement_name: 'Perfect!',
          achievement_description: 'Scored 100% on a quiz!',
          icon: 'star',
          points_awarded: 100
        });
      }
      
      // Flashcard achievements
      if (sessionType === 'flashcard' && !achievementKeys.has('first_flashcard')) {
        achievements.push({
          achievement_type: 'milestone',
          achievement_key: 'first_flashcard',
          achievement_name: 'Card Shark',
          achievement_description: 'Completed your first flashcard session!',
          icon: 'cards',
          points_awarded: 30
        });
      }
      
      // Study streak achievements (check separately)
      await this.checkStreakAchievements(db, userId, achievementKeys);
      
      // Insert new achievements
      if (achievements.length > 0) {
        const achievementRecords = achievements.map(achievement => ({
          user_id: userId,
          ...achievement
        }));
        
        await db
          .from('user_achievements')
          .insert(achievementRecords);
        
        // Add achievement notifications to recent activities
        for (const achievement of achievements) {
          await db
            .from('user_recent_activities')
            .insert({
              user_id: userId,
              activity_type: 'achievement_unlocked',
              title: achievement.achievement_name,
              description: achievement.achievement_description,
              icon: achievement.icon,
              points_earned: achievement.points_awarded,
              metadata: { achievement_key: achievement.achievement_key }
            });
        }
        
        logger.info('ActivityTracking', `Unlocked ${achievements.length} achievements for user ${userId}`);
      }
      
    } catch (error) {
      logger.error('ActivityTracking', 'Error checking achievements:', error);
    }
  }
  
  /**
   * Check streak-based achievements
   */
  async checkStreakAchievements(db, userId, achievementKeys) {
    try {
      // Get current streak using the database function
      const { data: streakData } = await db.rpc('calculate_user_streak', { p_user_id: userId });
      const currentStreak = streakData || 0;
      
      const streakAchievements = [
        { days: 3, key: '3_day_streak', name: 'Getting Started', description: '3-day study streak!', points: 75 },
        { days: 7, key: '7_day_streak', name: 'Week Warrior', description: '7-day study streak!', points: 150 },
        { days: 14, key: '14_day_streak', name: 'Two Weeks Strong', description: '14-day study streak!', points: 300 },
        { days: 30, key: '30_day_streak', name: 'Monthly Master', description: '30-day study streak!', points: 500 }
      ];
      
      const newStreakAchievements = streakAchievements
        .filter(streak => currentStreak >= streak.days && !achievementKeys.has(streak.key))
        .map(streak => ({
          user_id: userId,
          achievement_type: 'streak',
          achievement_key: streak.key,
          achievement_name: streak.name,
          achievement_description: streak.description,
          icon: 'flame',
          points_awarded: streak.points
        }));
      
      if (newStreakAchievements.length > 0) {
        await db
          .from('user_achievements')
          .insert(newStreakAchievements);
          
        // Add to recent activities
        for (const achievement of newStreakAchievements) {
          await db
            .from('user_recent_activities')
            .insert({
              user_id: userId,
              activity_type: 'achievement_unlocked',
              title: achievement.achievement_name,
              description: achievement.achievement_description,
              icon: achievement.icon,
              points_earned: achievement.points_awarded,
              metadata: { achievement_key: achievement.achievement_key, streak_days: currentStreak }
            });
        }
      }
      
    } catch (error) {
      logger.error('ActivityTracking', 'Error checking streak achievements:', error);
    }
  }
  
  // Helper methods for activity formatting
  getActivityTitle(sessionType, contentTitle, score, questionsAnswered) {
    switch (sessionType) {
      case 'quiz':
        return contentTitle || 'Quiz Completed';
      case 'flashcard':
        return contentTitle || 'Flashcard Session';
      case 'chat':
        return contentTitle || 'AI Chat Session';
      case 'file_upload':
      case 'file_study':
        return contentTitle || 'File Study Session';
      default:
        return 'Study Session';
    }
  }
  
  getActivityDescription(sessionType, score, questionsAnswered, duration) {
    switch (sessionType) {
      case 'quiz':
        if (score !== null && score !== undefined && questionsAnswered) {
          return `Scored ${score}% on ${questionsAnswered} questions`;
        }
        return 'Completed quiz';
      case 'flashcard':
        if (questionsAnswered) {
          return `Reviewed ${questionsAnswered} flashcards`;
        }
        return 'Reviewed flashcards';
      case 'chat':
        if (duration) {
          return `Chat session for ${duration} minutes`;
        }
        return 'Had AI chat session';
      case 'file_upload':
        return 'Uploaded study material';
      case 'file_study':
        return 'Studied uploaded material';
      default:
        return 'Study activity completed';
    }
  }
  
  getActivityIcon(sessionType) {
    // Names must be valid Ionicons (the mobile home screen renders them with
    // <Ionicons name={...} />). 'cards' is NOT a valid Ionicon — use 'albums'
    // to match the Flashcards tab bar icon.
    const iconMap = {
      quiz: 'trophy',
      flashcard: 'albums',
      chat: 'chatbubbles',
      file_upload: 'cloud-upload',
      file_study: 'book'
    };
    return iconMap[sessionType] || 'checkmark-circle';
  }
  
  getActivityType(sessionType) {
    const typeMap = {
      quiz: 'quiz_completed',
      flashcard: 'flashcard_session',
      chat: 'chat_session',
      file_upload: 'file_uploaded',
      file_study: 'file_studied'
    };
    return typeMap[sessionType] || 'activity_completed';
  }
  
  calculatePointsEarned(sessionType, score, questionsAnswered, duration) {
    let basePoints = 0;
    
    switch (sessionType) {
      case 'quiz':
        basePoints = Math.round((score || 0) / 100 * (questionsAnswered || 10) * 2);
        break;
      case 'flashcard':
        basePoints = Math.min((questionsAnswered || 0), 50); // Max 50 points
        break;
      case 'chat':
        basePoints = Math.min(Math.round((duration || 0) / 5), 30); // 1 point per 5 minutes, max 30
        break;
      case 'file_upload':
        basePoints = 20;
        break;
      case 'file_study':
        basePoints = Math.min(Math.round((duration || 0) / 10), 20); // 1 point per 10 minutes, max 20
        break;
    }
    
    return Math.max(basePoints, 5); // Minimum 5 points for any activity
  }

  /**
   * Award XP for an activity using the database function
   */
  async awardActivityXP(db, userId, sessionType, pointsEarned, score, sessionId) {
    try {
      const xpSourceMap = {
        quiz: 'quiz',
        flashcard: 'flashcard',
        chat: 'chat',
        file_upload: 'upload',
        file_study: 'upload',
      };

      const sourceType = xpSourceMap[sessionType] || 'quiz';
      let xpAmount = pointsEarned;
      const reason = this.getXPReason(sessionType, score);

      // Award base XP
      await db.rpc('award_xp', {
        p_user_id: userId,
        p_amount: xpAmount,
        p_reason: reason,
        p_source_type: sourceType,
        p_source_id: sessionId || null,
        p_metadata: { sessionType, score },
      });

      // Award perfect quiz bonus
      if (sessionType === 'quiz' && score === 100) {
        await db.rpc('award_xp', {
          p_user_id: userId,
          p_amount: 100,
          p_reason: 'Perfect quiz score bonus!',
          p_source_type: 'perfect_quiz',
          p_source_id: sessionId || null,
          p_metadata: { sessionType, score },
        });
      }

      logger.info('ActivityTracking', `Awarded ${xpAmount} XP to user ${userId} for ${sessionType}`);
    } catch (error) {
      // Don't throw - XP award failure shouldn't break activity tracking
      logger.error('ActivityTracking', 'Error awarding XP:', error?.message);
    }
  }

  getXPReason(sessionType, score) {
    switch (sessionType) {
      case 'quiz':
        return score === 100 ? 'Completed quiz with perfect score!' : 'Completed a quiz';
      case 'flashcard':
        return 'Reviewed flashcard deck';
      case 'chat':
        return 'AI tutoring session';
      case 'file_upload':
        return 'Uploaded study material';
      case 'file_study':
        return 'Studied uploaded material';
      default:
        return 'Study activity completed';
    }
  }

  /**
   * Record an activity reported by a client (`POST /api/stats/track-activity`).
   *
   * Only activities the server cannot observe are recorded, once per
   * `activityId`, for content the user owns, with a fixed XP amount. Quizzes,
   * flashcard sessions, chats and uploads are recorded by their own endpoints,
   * so a report of one of those is acknowledged without writing anything.
   *
   * @returns {Promise<{ recorded: boolean, duplicate: boolean, session: { id: string|null, duration_minutes: number, pointsEarned: number } }>}
   */
  async trackClientActivity(userId, { sessionType, activityId, contentId, startTime, endTime } = {}) {
    if (SERVER_RECORDED_ACTIVITIES.includes(sessionType)) {
      return { recorded: false, duplicate: false, session: { id: null, duration_minutes: 0, pointsEarned: 0 } };
    }
    if (!CLIENT_REPORTED_ACTIVITIES.includes(sessionType)) {
      throw new StudyError(400, 'INVALID_ACTIVITY_TYPE', 'This activity type cannot be reported');
    }
    if (typeof activityId !== 'string' || !activityId.trim() || activityId.length > 120) {
      throw new StudyError(400, 'ACTIVITY_ID_REQUIRED', 'activityId is required (a unique id for this activity, at most 120 characters)');
    }
    const start = startTime ? new Date(startTime) : new Date();
    const end = endTime ? new Date(endTime) : start;
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
      throw new StudyError(400, 'INVALID_ACTIVITY', 'startTime / endTime are not valid');
    }
    const durationMinutes = Math.min(Math.round((end - start) / 1000 / 60), MAX_CLIENT_SESSION_MINUTES);

    const outcome = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${userId}:activity:${activityId}`]);
      const replay = await client.query(
        `SELECT id, duration_minutes FROM user_study_sessions
          WHERE user_id = $1 AND session_type = $2 AND metadata->>'activityId' = $3
          LIMIT 1`,
        [userId, sessionType, activityId],
      );
      if (replay.rows[0]) {
        return { recorded: true, duplicate: true, session: { id: replay.rows[0].id, duration_minutes: replay.rows[0].duration_minutes || 0, pointsEarned: 0 } };
      }

      const file = isUuid(contentId)
        ? await client.query('SELECT id, name FROM files WHERE id = $1 AND user_id = $2', [contentId, userId])
        : { rows: [] };
      if (!file.rows[0]) throw new StudyError(404, 'FILE_NOT_FOUND', 'File not found');
      const title = file.rows[0].name || 'File Study Session';

      const session = await client.query(
        `INSERT INTO user_study_sessions (user_id, session_type, content_id, content_title, start_time, end_time, duration_minutes, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING id`,
        [userId, sessionType, contentId, title, start.toISOString(), end.toISOString(), durationMinutes, JSON.stringify({ activityId, fileId: contentId })],
      );
      const sessionId = session.rows[0].id;

      const day = end.toISOString().slice(0, 10);
      // Daily goals before XP: the same lock order as quiz and flashcard completions.
      if (durationMinutes > 0) {
        await client.query(
          `INSERT INTO user_daily_goals (user_id, goal_date, quiz_goal, flashcard_goal, chat_goal, file_goal, study_time_goal, study_time_minutes)
           VALUES ($1, $2::date, 1, 1, 1, 0, 0, $3)
           ON CONFLICT (user_id, goal_date) DO UPDATE SET
             study_time_minutes = COALESCE(user_daily_goals.study_time_minutes, 0) + $3,
             updated_at = now()`,
          [userId, day, durationMinutes],
        );
      }

      // One award per file per day, however many sessions are reported.
      const award = await awardXpOnce({
        userId,
        amount: XP_AWARDS.file_study,
        reason: this.getXPReason(sessionType),
        sourceType: sessionType,
        sourceId: `${contentId}:${day}`,
        metadata: { sessionType, activityId, sessionId },
      }, client);
      const pointsEarned = award.awarded ? XP_AWARDS.file_study : 0;

      await client.query(
        `INSERT INTO user_recent_activities (user_id, activity_type, title, description, icon, points_earned, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          userId,
          this.getActivityType(sessionType),
          title,
          this.getActivityDescription(sessionType, null, null, durationMinutes),
          this.getActivityIcon(sessionType),
          pointsEarned,
          JSON.stringify({ activityId, fileId: contentId, duration: durationMinutes, sessionId }),
        ],
      );
      return { recorded: true, duplicate: false, session: { id: sessionId, duration_minutes: durationMinutes, pointsEarned } };
    });

    if (!outcome.duplicate) {
      await clearDashboardCache(userId).catch((error) => logger.error('ActivityTracking', 'Failed to clear cache:', error));
    }
    return outcome;
  }

  /**
   * Get user's dashboard statistics
   * @param {string} userId - User ID
   * @returns {Promise<Object>} Dashboard statistics
   */
  async getDashboardStats(userId) {
    const db = getDb();
    
    try {
      // Get user profile including XP data
      const { data: profile } = await db
        .from('profiles')
        .select('id, email, full_name, avatar_url, student_type, total_xp, current_level, level_name, study_streak')
        .eq('id', userId)
        .single();
      
      // Get current stats from daily stats table (latest entry)
      let { data: latestStats } = await db
        .from('user_stats_daily')
        .select('*')
        .eq('user_id', userId)
        .order('stats_date', { ascending: false })
        .limit(1)
        .single();
      
      // If no stats in new table, calculate from existing data
      if (!latestStats) {
        logger.info('ActivityTracking', 'No stats in user_stats_daily, calculating from existing data');
        
        // Get quiz count - number of quizzes created by the user
        const { count: quizCount } = await db
          .from('quizzes')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', userId);
        
        // Get study sessions count
        const { count: sessionCount } = await db
          .from('study_sessions')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', userId);
        
        // Get total study hours from chat conversations
        const { data: conversations } = await db
          .from('chat_conversations')
          .select('created_at')
          .eq('user_id', userId)
          .order('created_at', { ascending: true });
        
        let totalHours = 0;
        if (conversations && conversations.length > 0) {
          const sessionDurations = [];
          for (let i = 0; i < conversations.length - 1; i++) {
            const current = new Date(conversations[i].created_at);
            const next = new Date(conversations[i + 1].created_at);
            const diffMinutes = (next - current) / (1000 * 60);
            if (diffMinutes <= 30) {
              sessionDurations.push(diffMinutes);
            }
          }
          const totalMinutes = sessionDurations.reduce((sum, duration) => sum + duration, 0);
          totalHours = Math.round(totalMinutes / 60 * 10) / 10;
        }
        
        // Calculate streak
        let streakData = 0;
        try {
          const { data } = await db.rpc('calculate_user_streak', { p_user_id: userId });
          streakData = data || 0;
        } catch (error) {
          logger.warn('ActivityTracking', 'Failed to calculate streak:', error);
          streakData = 0;
        }
        
        // Create temporary stats object
        latestStats = {
          total_quizzes: quizCount || 0,
          total_flashcards: 0, // Will be 0 for now
          total_chat_sessions: sessionCount || 0,
          total_study_minutes: Math.round(totalHours * 60),
          current_streak: streakData || 0,
          best_streak: streakData || 0,
          total_points: 0, // Will be 0 for now
          average_quiz_score: 0,
          total_questions_answered: 0,
          total_correct_answers: 0
        };
      }
      
      // Get today's daily goals
      const today = new Date().toISOString().split('T')[0];
      const { data: dailyGoal } = await db
        .from('user_daily_goals')
        .select('*')
        .eq('user_id', userId)
        .eq('goal_date', today)
        .single();
      
      // Get recent activities (last 10)
      const { data: recentActivities } = await db
        .from('user_recent_activities')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(10);
      
      // Get recent achievements (last 5)
      const { data: achievements } = await db
        .from('user_achievements')
        .select('id, achievement_type, achievement_name, achievement_description, icon, points_awarded, unlocked_at, metadata')
        .eq('user_id', userId)
        .order('unlocked_at', { ascending: false })
        .limit(5);
      
      return {
        user: {
          id: userId,
          name: profile?.full_name || profile?.email?.split('@')[0] || 'Student',
          email: profile?.email,
          avatar_url: profile?.avatar_url,
          student_type: profile?.student_type,
          totalXP: profile?.total_xp || 0,
          level: profile?.current_level || 1,
          levelName: profile?.level_name || 'Curious Learner',
        },
        currentStats: {
          totalQuizzes: latestStats?.total_quizzes || 0,
          totalFlashcards: latestStats?.total_flashcards || 0,
          totalSessions: latestStats?.total_chat_sessions || 0,
          totalStudyMinutes: latestStats?.total_study_minutes || 0,
          currentStreak: latestStats?.current_streak || 0,
          bestStreak: latestStats?.best_streak || 0,
          totalPoints: latestStats?.total_points || 0,
          averageQuizScore: latestStats?.average_quiz_score || 0,
          questionsAnswered: latestStats?.total_questions_answered || 0,
          correctAnswers: latestStats?.total_correct_answers || 0
        },
        dailyGoal,
        recentActivities: (recentActivities || []).map(activity => ({
          id: activity.id,
          type: activity.activity_type,
          title: activity.title,
          description: activity.description,
          icon: activity.icon,
          pointsEarned: activity.points_earned,
          timestamp: activity.created_at,
          metadata: activity.metadata
        })),
        achievements: (achievements || []).map(achievement => ({
          id: achievement.id,
          type: achievement.achievement_type,
          name: achievement.achievement_name,
          description: achievement.achievement_description,
          icon: achievement.icon,
          pointsAwarded: achievement.points_awarded,
          unlockedAt: achievement.unlocked_at,
          metadata: achievement.metadata
        }))
      };
    } catch (error) {
      logger.error('ActivityTracking', 'Error fetching dashboard stats:', error);
      throw error;
    }
  }
}

export default new ActivityTrackingService();