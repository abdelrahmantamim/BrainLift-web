import express from 'express';
import { getDb } from '../config/services.config.js';
import { query } from '../db/index.js';
import { awardXpOnce, XP_AWARDS } from '../services/activityTracking.service.js';
import logger from '../utils/serverLogger.js';
import { StudyError, sendStudyError } from '../utils/studyErrors.js';

const router = express.Router();

// XP for these is granted by the server at the moment the activity itself is
// recorded (a quiz attempt, a completed flashcard session, a chat, an upload).
// A client asking for it again is told it has already been awarded.
const AWARDED_WITH_THE_ACTIVITY = new Set(['quiz', 'perfect_quiz', 'flashcard', 'chat', 'upload']);
const STREAK_BONUS_DAYS = [7, 30, 100];

const todayUtc = () => new Date().toISOString().split('T')[0];

/**
 * What a client may claim, and what the server checks before granting it.
 * The amount always comes from XP_AWARDS and the source id (which is what
 * makes a claim count once) is always built here, never taken on trust.
 */
async function resolveClaim(userId, sourceType, sourceId) {
  switch (sourceType) {
    case 'daily_login': {
      const date = todayUtc();
      return { amount: XP_AWARDS.daily_login, reason: 'Daily login bonus', sourceId: date, metadata: { date } };
    }
    case 'daily_quests': {
      const date = todayUtc();
      const { rows } = await query(
        'SELECT is_completed FROM user_daily_goals WHERE user_id = $1 AND goal_date = $2::date',
        [userId, date],
      );
      if (!rows[0]?.is_completed) {
        throw new StudyError(409, 'NOT_ELIGIBLE', "Today's daily quests are not complete yet");
      }
      return { amount: XP_AWARDS.daily_quests, reason: 'Completed all daily quests', sourceId: date, metadata: { date } };
    }
    case 'signup_bonus':
      return { amount: XP_AWARDS.signup_bonus, reason: 'Welcome bonus', sourceId: 'signup', metadata: {} };
    case 'streak_bonus': {
      const days = Number(sourceId);
      if (!STREAK_BONUS_DAYS.includes(days)) {
        throw new StudyError(400, 'INVALID_SOURCE_ID', `sourceId must be the streak length being claimed: ${STREAK_BONUS_DAYS.join(', ')}`);
      }
      const { rows } = await query('SELECT calculate_user_streak($1) AS streak', [userId]);
      if ((rows[0]?.streak || 0) < days) {
        throw new StudyError(409, 'NOT_ELIGIBLE', `A ${days}-day streak has not been reached yet`);
      }
      return { amount: XP_AWARDS[`streak_bonus_${days}`], reason: `${days}-day streak bonus`, sourceId: String(days), metadata: { days } };
    }
    default:
      throw new StudyError(400, 'INVALID_SOURCE_TYPE', 'Invalid sourceType');
  }
}

async function currentXp(userId) {
  const { rows } = await query('SELECT total_xp, current_level, level_name FROM profiles WHERE id = $1', [userId]);
  return {
    totalXP: rows[0]?.total_xp || 0,
    level: rows[0]?.current_level || 1,
    levelName: rows[0]?.level_name || 'Curious Learner',
  };
}

// GET /api/xp/profile - Get user's XP profile
router.get('/profile', async (req, res) => {
  try {
    const userId = req.userId;
    const db = getDb();

    const { data: profile, error } = await db
      .from('profiles')
      .select('total_xp, current_level, level_name, study_streak')
      .eq('id', userId)
      .single();

    if (error) {
      logger.error('XP', 'Error fetching XP profile:', error);
      return res.status(500).json({ error: { message: 'Failed to fetch XP profile' } });
    }

    // Calculate progress to next level
    const levelThresholds = [0, 200, 500, 900, 1500, 2500, 3500, 5000, 7000, 10000, Infinity];
    const currentLevelIndex = (profile.current_level || 1) - 1;
    const currentThreshold = levelThresholds[currentLevelIndex] || 0;
    const nextThreshold = levelThresholds[currentLevelIndex + 1] || Infinity;
    const xpInCurrentLevel = (profile.total_xp || 0) - currentThreshold;
    const xpNeededForNext = nextThreshold - currentThreshold;
    const progress = nextThreshold === Infinity ? 1 : xpInCurrentLevel / xpNeededForNext;

    res.json({
      totalXP: profile.total_xp || 0,
      level: profile.current_level || 1,
      levelName: profile.level_name || 'Curious Learner',
      streak: profile.study_streak || 0,
      progress: Math.min(Math.max(progress, 0), 1),
      xpToNextLevel: nextThreshold === Infinity ? 0 : nextThreshold - (profile.total_xp || 0),
      nextLevelXP: nextThreshold === Infinity ? null : nextThreshold,
    });
  } catch (error) {
    logger.error('XP', 'Error in /profile:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// POST /api/xp/award - Claim XP for something the server can check.
// Body: { sourceType, sourceId? }. `amount`, `reason` and `metadata` from older
// clients are ignored: the server decides all three.
router.post('/award', async (req, res) => {
  try {
    const userId = req.userId;
    const { sourceType } = req.body || {};
    const rawSourceId = req.body?.sourceId;
    const sourceId = typeof rawSourceId === 'number' ? String(rawSourceId) : rawSourceId;

    if (typeof sourceType !== 'string' || !sourceType) {
      throw new StudyError(400, 'SOURCE_TYPE_REQUIRED', 'sourceType is required');
    }
    if (sourceId !== undefined && sourceId !== null && (typeof sourceId !== 'string' || !sourceId || sourceId.length > 120)) {
      throw new StudyError(400, 'INVALID_SOURCE_ID', 'sourceId must be a short text id');
    }

    if (AWARDED_WITH_THE_ACTIVITY.has(sourceType)) {
      if (!sourceId) {
        throw new StudyError(400, 'SOURCE_ID_REQUIRED', 'sourceId is required');
      }
      return res.json({
        success: true,
        alreadyAwarded: true,
        xpAwarded: 0,
        ...(await currentXp(userId)),
        levelChanged: false,
        message: 'XP for this activity is awarded when the activity is recorded',
      });
    }

    const claim = await resolveClaim(userId, sourceType, sourceId);
    const award = await awardXpOnce({ userId, sourceType, ...claim });

    res.json({
      success: true,
      alreadyAwarded: !award.awarded,
      xpAwarded: award.amount,
      totalXP: award.totalXP || 0,
      level: award.level || 1,
      levelName: award.levelName || 'Curious Learner',
      levelChanged: award.levelChanged || false,
      ...(award.awarded ? {} : { message: 'This XP has already been awarded' }),
    });
  } catch (error) {
    if (!(error instanceof StudyError)) logger.error('XP', 'Error in /award:', error);
    sendStudyError(res, error);
  }
});

// GET /api/xp/history - Get XP transaction history
router.get('/history', async (req, res) => {
  try {
    const userId = req.userId;
    const db = getDb();
    const { limit = 20, offset = 0 } = req.query;

    const { data: transactions, error, count } = await db
      .from('xp_transactions')
      .select('*', { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(Number(offset), Number(offset) + Number(limit) - 1);

    if (error) {
      logger.error('XP', 'Error fetching XP history:', error);
      return res.status(500).json({ error: { message: 'Failed to fetch XP history' } });
    }

    res.json({
      transactions: (transactions || []).map(t => ({
        id: t.id,
        amount: t.amount,
        reason: t.reason,
        sourceType: t.source_type,
        sourceId: t.source_id,
        metadata: t.metadata,
        createdAt: t.created_at,
      })),
      pagination: {
        total: count || 0,
        limit: Number(limit),
        offset: Number(offset),
        hasMore: (Number(offset) + Number(limit)) < (count || 0),
      },
    });
  } catch (error) {
    logger.error('XP', 'Error in /history:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// GET /api/xp/leaderboard - Get XP leaderboard
router.get('/leaderboard', async (req, res) => {
  try {
    const userId = req.userId;
    const db = getDb();
    const { limit = 10 } = req.query;

    const { data: leaders, error } = await db
      .from('profiles')
      .select('id, full_name, avatar_url, total_xp, current_level, level_name')
      .order('total_xp', { ascending: false })
      .limit(Number(limit));

    if (error) {
      logger.error('XP', 'Error fetching leaderboard:', error);
      return res.status(500).json({ error: { message: 'Failed to fetch leaderboard' } });
    }

    // Find current user's rank
    const { count: userRank } = await db
      .from('profiles')
      .select('id', { count: 'exact', head: true })
      .gt('total_xp', leaders?.find(l => l.id === userId)?.total_xp || 0);

    res.json({
      leaderboard: (leaders || []).map((l, index) => ({
        rank: index + 1,
        userId: l.id,
        name: l.full_name || 'Anonymous',
        avatarUrl: l.avatar_url,
        totalXP: l.total_xp,
        level: l.current_level,
        levelName: l.level_name,
        isCurrentUser: l.id === userId,
      })),
      userRank: (userRank || 0) + 1,
    });
  } catch (error) {
    logger.error('XP', 'Error in /leaderboard:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// GET /api/xp/achievements - Get all achievements for user
router.get('/achievements', async (req, res) => {
  try {
    const userId = req.userId;
    const db = getDb();

    const { data: achievements, error } = await db
      .from('user_achievements')
      .select('*')
      .eq('user_id', userId)
      .order('unlocked_at', { ascending: false });

    if (error) {
      logger.error('XP', 'Error fetching achievements:', error);
      return res.status(500).json({ error: { message: 'Failed to fetch achievements' } });
    }

    // Define all available achievements
    const allAchievements = [
      { key: 'first_quiz', name: 'Quiz Master', description: 'Complete your first quiz', icon: 'trophy', points: 50, type: 'milestone' },
      { key: 'first_flashcard', name: 'Card Collector', description: 'Review your first flashcard deck', icon: 'cards', points: 30, type: 'milestone' },
      { key: 'first_chat', name: 'Curious Mind', description: 'Have your first AI chat session', icon: 'chatbubbles', points: 20, type: 'milestone' },
      { key: 'perfect_score', name: 'Perfectionist', description: 'Score 100% on a quiz', icon: 'star', points: 100, type: 'score' },
      { key: 'streak_3', name: 'Getting Started', description: 'Maintain a 3-day study streak', icon: 'flame', points: 75, type: 'streak' },
      { key: 'streak_7', name: 'Week Warrior', description: 'Maintain a 7-day study streak', icon: 'flame', points: 150, type: 'streak' },
      { key: 'streak_14', name: 'Fortnight Fighter', description: 'Maintain a 14-day study streak', icon: 'flame', points: 300, type: 'streak' },
      { key: 'streak_30', name: 'Monthly Master', description: 'Maintain a 30-day study streak', icon: 'flame', points: 500, type: 'streak' },
      { key: 'streak_100', name: 'Century Scholar', description: 'Maintain a 100-day study streak', icon: 'flame', points: 1000, type: 'streak' },
      { key: 'speed_demon', name: 'Speed Demon', description: 'Complete a quiz in under 2 minutes', icon: 'flash', points: 75, type: 'special' },
      { key: 'night_owl', name: 'Night Owl', description: 'Study after 10 PM', icon: 'moon', points: 25, type: 'special' },
      { key: 'early_bird', name: 'Early Bird', description: 'Study before 7 AM', icon: 'sunny', points: 25, type: 'special' },
    ];

    const unlockedKeys = new Set((achievements || []).map(a => a.achievement_key));

    res.json({
      unlocked: (achievements || []).map(a => ({
        id: a.id,
        key: a.achievement_key,
        name: a.achievement_name,
        description: a.achievement_description,
        icon: a.icon,
        pointsAwarded: a.points_awarded,
        unlockedAt: a.unlocked_at,
        type: a.achievement_type,
      })),
      available: allAchievements
        .filter(a => !unlockedKeys.has(a.key))
        .map(a => ({
          key: a.key,
          name: a.name,
          description: a.description,
          icon: a.icon,
          points: a.points,
          type: a.type,
        })),
      totalUnlocked: achievements?.length || 0,
      totalAvailable: allAchievements.length,
    });
  } catch (error) {
    logger.error('XP', 'Error in /achievements:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// POST /api/xp/daily-login - Claim daily login XP
router.post('/daily-login', async (req, res) => {
  try {
    const userId = req.userId;
    const today = todayUtc();

    // Once per UTC day: the date is the award's source id.
    const award = await awardXpOnce({
      userId,
      amount: XP_AWARDS.daily_login,
      reason: 'Daily login bonus',
      sourceType: 'daily_login',
      sourceId: today,
      metadata: { date: today },
    });

    if (!award.awarded) {
      return res.json({
        success: true,
        alreadyClaimed: true,
        message: 'Daily login XP already claimed today',
      });
    }

    res.json({
      success: true,
      alreadyClaimed: false,
      xpAwarded: award.amount,
      totalXP: award.totalXP || 0,
      level: award.level || 1,
      levelName: award.levelName || 'Curious Learner',
      levelChanged: award.levelChanged || false,
    });
  } catch (error) {
    logger.error('XP', 'Error in /daily-login:', error);
    sendStudyError(res, error);
  }
});

export default router;
