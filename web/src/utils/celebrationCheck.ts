import { xpService } from '../services/xp.service';
import { currentUserId, getUserItem, setUserItem } from '../lib/userStorage';

// Stored per user (lib/userStorage.ts) so one student's level is never
// compared with another's on a shared browser.
const LEVEL_KEY = 'lastKnownLevel';
const ACH_KEY = 'lastKnownAchievements';

type Celebration = {
  showLevelUp: (levelName: string, level: number) => void;
  showAchievement: (a: { name: string; description?: string; icon?: string; points?: number }) => void;
  showConfetti: () => void;
};

export async function checkCelebrations(celebration: Celebration): Promise<void> {
  try {
    const userId = currentUserId();
    if (!userId) return;

    const profile = await xpService.getProfile();
    // The answer may arrive after a sign-out or for a different student.
    if (currentUserId() !== userId) return;
    const lastLevel = Number(getUserItem(LEVEL_KEY, userId) ?? '0');
    if (lastLevel > 0 && profile.level > lastLevel) {
      celebration.showLevelUp(profile.levelName, profile.level);
    }
    setUserItem(LEVEL_KEY, String(profile.level), userId);

    const data = await xpService.getAchievements();
    if (currentUserId() !== userId) return;
    const known: string[] = JSON.parse(getUserItem(ACH_KEY, userId) ?? '[]');
    const unlockedKeys = data.unlocked.map(a => a.key);
    if (known.length > 0) {
      data.unlocked
        .filter(a => !known.includes(a.key))
        .forEach(a =>
          celebration.showAchievement({
            name: a.name, description: a.description, icon: a.icon, points: a.pointsAwarded,
          })
        );
    }
    setUserItem(ACH_KEY, JSON.stringify(unlockedKeys), userId);
  } catch {
    // Celebrations are best-effort; never surface errors.
  }
}
