import { describe, it, expect, vi, beforeEach } from 'vitest';
import { checkCelebrations } from '../celebrationCheck';
import { xpService } from '../../services/xp.service';

vi.mock('../../services/xp.service', () => ({
  xpService: {
    getProfile: vi.fn(),
    getAchievements: vi.fn(),
  },
}));

const mockedXpService = vi.mocked(xpService, true);

const USER_ID = 'user-a';
const levelKey = (userId = USER_ID) => `brainlift:user:${userId}:lastKnownLevel`;
const achievementsKey = (userId = USER_ID) => `brainlift:user:${userId}:lastKnownAchievements`;

function signInAs(userId: string) {
  localStorage.setItem('user_data', JSON.stringify({ id: userId, email: `${userId}@example.com` }));
}

function makeCelebration() {
  return {
    showLevelUp: vi.fn(),
    showAchievement: vi.fn(),
    showConfetti: vi.fn(),
  };
}

describe('checkCelebrations', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    signInAs(USER_ID);
  });

  it('on first run, stores state and celebrates nothing', async () => {
    mockedXpService.getProfile.mockResolvedValue({
      totalXP: 250, level: 2, levelName: 'Rising Star', streak: 1, progress: 0.5, xpToNextLevel: 250, nextLevelXP: 500,
    });
    mockedXpService.getAchievements.mockResolvedValue({
      unlocked: [{ key: 'first_quiz', name: 'First Quiz', description: 'd', icon: '🎯', pointsAwarded: 10, type: 'milestone' }],
      available: [],
      totalUnlocked: 1,
      totalAvailable: 1,
    });

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(celebration.showLevelUp).not.toHaveBeenCalled();
    expect(celebration.showAchievement).not.toHaveBeenCalled();
    expect(localStorage.getItem(levelKey())).toBe('2');
    expect(JSON.parse(localStorage.getItem(achievementsKey()) ?? '[]')).toEqual(['first_quiz']);
    // Nothing is written to the keys every account used to share.
    expect(localStorage.getItem('lastKnownLevel')).toBeNull();
    expect(localStorage.getItem('lastKnownAchievements')).toBeNull();
  });

  it('fires showLevelUp when level increases from 2 to 3', async () => {
    localStorage.setItem(levelKey(), '2');
    localStorage.setItem(achievementsKey(), JSON.stringify([]));
    mockedXpService.getProfile.mockResolvedValue({
      totalXP: 600, level: 3, levelName: 'Quick Learner', streak: 1, progress: 0.2, xpToNextLevel: 300, nextLevelXP: 900,
    });
    mockedXpService.getAchievements.mockResolvedValue({
      unlocked: [], available: [], totalUnlocked: 0, totalAvailable: 0,
    });

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(celebration.showLevelUp).toHaveBeenCalledWith('Quick Learner', 3);
  });

  it('fires showAchievement for a newly unlocked achievement key', async () => {
    localStorage.setItem(levelKey(), '3');
    localStorage.setItem(achievementsKey(), JSON.stringify(['first_quiz']));
    mockedXpService.getProfile.mockResolvedValue({
      totalXP: 600, level: 3, levelName: 'Quick Learner', streak: 1, progress: 0.2, xpToNextLevel: 300, nextLevelXP: 900,
    });
    mockedXpService.getAchievements.mockResolvedValue({
      unlocked: [
        { key: 'first_quiz', name: 'First Quiz', description: 'd', icon: '🎯', pointsAwarded: 10, type: 'milestone' },
        { key: 'streak_7', name: 'Week Warrior', description: 'd2', icon: '🔥', pointsAwarded: 50, type: 'streak' },
      ],
      available: [],
      totalUnlocked: 2,
      totalAvailable: 2,
    });

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(celebration.showAchievement).toHaveBeenCalledTimes(1);
    expect(celebration.showAchievement).toHaveBeenCalledWith({
      name: 'Week Warrior', description: 'd2', icon: '🔥', points: 50,
    });
  });

  it('fires for a same-category, different-key achievement (regression for the mobile .type bug)', async () => {
    // Both achievements share `type: 'streak'` but have distinct keys -- diffing by
    // key (not type/category) must still detect the new one.
    localStorage.setItem(levelKey(), '3');
    localStorage.setItem(achievementsKey(), JSON.stringify(['streak_7']));
    mockedXpService.getProfile.mockResolvedValue({
      totalXP: 900, level: 3, levelName: 'Quick Learner', streak: 30, progress: 0, xpToNextLevel: 0, nextLevelXP: 900,
    });
    mockedXpService.getAchievements.mockResolvedValue({
      unlocked: [
        { key: 'streak_7', name: 'Week Warrior', description: 'd', icon: '🔥', pointsAwarded: 50, type: 'streak' },
        { key: 'streak_30', name: 'Monthly Master', description: 'd2', icon: '🔥', pointsAwarded: 150, type: 'streak' },
      ],
      available: [],
      totalUnlocked: 2,
      totalAvailable: 2,
    });

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(celebration.showAchievement).toHaveBeenCalledTimes(1);
    expect(celebration.showAchievement).toHaveBeenCalledWith({
      name: 'Monthly Master', description: 'd2', icon: '🔥', points: 150,
    });
  });

  it('resolves without throwing when the service rejects', async () => {
    mockedXpService.getProfile.mockRejectedValue(new Error('network error'));
    mockedXpService.getAchievements.mockRejectedValue(new Error('network error'));

    const celebration = makeCelebration();
    await expect(checkCelebrations(celebration)).resolves.toBeUndefined();
    expect(celebration.showLevelUp).not.toHaveBeenCalled();
    expect(celebration.showAchievement).not.toHaveBeenCalled();
  });

  it("never compares one student's level with another's on the same browser", async () => {
    // Student A reached level 2 and one achievement on this browser.
    localStorage.setItem(levelKey('user-a'), '2');
    localStorage.setItem(achievementsKey('user-a'), JSON.stringify(['first_quiz']));

    // Student B signs in at level 5 with a different achievement.
    signInAs('user-b');
    mockedXpService.getProfile.mockResolvedValue({
      totalXP: 2000, level: 5, levelName: 'Scholar', streak: 3, progress: 0.1, xpToNextLevel: 500, nextLevelXP: 2500,
    });
    mockedXpService.getAchievements.mockResolvedValue({
      unlocked: [{ key: 'streak_7', name: 'Week Warrior', description: 'd', icon: '🔥', pointsAwarded: 50, type: 'streak' }],
      available: [],
      totalUnlocked: 1,
      totalAvailable: 1,
    });

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(celebration.showLevelUp).not.toHaveBeenCalled();
    expect(celebration.showAchievement).not.toHaveBeenCalled();
    expect(localStorage.getItem(levelKey('user-b'))).toBe('5');
    expect(localStorage.getItem(levelKey('user-a'))).toBe('2');
  });

  it('does nothing when nobody is signed in', async () => {
    localStorage.clear();

    const celebration = makeCelebration();
    await checkCelebrations(celebration);

    expect(mockedXpService.getProfile).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });
});
