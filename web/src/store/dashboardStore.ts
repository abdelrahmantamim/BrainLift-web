import { create } from 'zustand';
import { statsService } from '@/services/stats.service';
import type { DashboardData, RecentActivity, DailyGoals } from '@/services/stats.service';
import { sync } from '@/sync';
import { registerResettable } from './resetRegistry';
import toast from 'react-hot-toast';

/** Key of the last successful dashboard payload in the per-user drafts store. */
export const DASHBOARD_CACHE_KEY = 'dashboard-cache';
export const DASHBOARD_REFRESH_MS = 30_000;

interface DashboardCache {
  /** Checked on read so one student's numbers are never shown to another. */
  userId: string;
  savedAt: number;
  dashboardData: DashboardData | null;
  dailyGoals: DailyGoals | null;
  recentActivities: RecentActivity[];
}

interface DashboardState {
  // Data
  dashboardData: DashboardData | null;
  recentActivities: RecentActivity[];
  dailyGoals: DailyGoals | null;

  /** The signed-in user the data above belongs to. */
  ownerId: string | null;
  /**
   * live  – what is on screen came from the server in this visit.
   * saved – it is the last copy this device had (restored from the cache, or
   *         kept on screen after a refresh failed).
   * none  – nothing to show yet.
   */
  dataSource: 'none' | 'live' | 'saved';
  /** When the data on screen was fetched (ms since epoch). */
  savedAt: number | null;

  // Loading states
  isLoading: boolean;
  isLoadingActivities: boolean;
  isLoadingGoals: boolean;
  isRefreshing: boolean;

  // Error states
  error: string | null;
  activitiesError: string | null;
  goalsError: string | null;

  // Auto-refresh
  refreshInterval: ReturnType<typeof setInterval> | null;
  lastRefresh: Date | null;

  // Actions
  setAccount: (userId: string | null) => void;
  loadCached: () => Promise<void>;
  fetchDashboardData: () => Promise<void>;
  fetchRecentActivities: (params?: { limit?: number; offset?: number; type?: string }) => Promise<void>;
  fetchDailyGoals: (date?: string) => Promise<void>;
  updateDailyGoals: (goals: { quizzes?: number; flashcards?: number; chatSessions?: number; files?: number; studyMinutes?: number }) => Promise<void>;
  refreshAll: () => Promise<void>;
  startAutoRefresh: () => void;
  stopAutoRefresh: () => void;
  clearError: () => void;
}

const EMPTY_DATA = {
  dashboardData: null,
  recentActivities: [] as RecentActivity[],
  dailyGoals: null,
  dataSource: 'none' as const,
  savedAt: null,
  lastRefresh: null,
  error: null,
  activitiesError: null,
  goalsError: null,
};

function messageOf(error: unknown, fallback: string): string {
  const data = error as { response?: { data?: { message?: string; error?: { message?: string } | string } }; message?: string } | null;
  const body = data?.response?.data;
  const fromBody = typeof body?.error === 'string' ? body.error : body?.error?.message || body?.message;
  return fromBody || fallback;
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

// Module-level because a listener has to be removed with the same function it
// was added with, and the store holds plain data.
let visibilityListener: (() => void) | null = null;

export const useDashboardStore = create<DashboardState>((set, get) => {
  /** Writes what is on screen to the drafts store. Never throws: the cache is a convenience. */
  const persist = () => {
    const { ownerId, dashboardData, dailyGoals, recentActivities, savedAt } = get();
    if (!ownerId || !dashboardData) return;
    const payload: DashboardCache = {
      userId: ownerId,
      savedAt: savedAt ?? Date.now(),
      dashboardData,
      dailyGoals,
      recentActivities,
    };
    try {
      void sync.drafts.set(DASHBOARD_CACHE_KEY, payload).catch(() => undefined);
    } catch {
      /* the cache is optional */
    }
  };

  const tick = () => {
    if (isHidden() || isBrowserOffline()) return;
    void get().refreshAll();
  };

  const clearTimer = () => {
    const interval = get().refreshInterval;
    if (interval) {
      clearInterval(interval);
      set({ refreshInterval: null });
    }
  };

  return {
    ...EMPTY_DATA,
    ownerId: null,
    isLoading: false,
    isLoadingActivities: false,
    isLoadingGoals: false,
    isRefreshing: false,
    refreshInterval: null,

    setAccount: (userId) => {
      if (get().ownerId === userId) return;
      // A different student signed in on this browser: drop everything the
      // previous one loaded before anything is rendered.
      // `isRefreshing` goes too: a refresh still running for the previous
      // student must not hold up the first one for this student (its answers
      // are dropped by the owner check when they arrive).
      set({ ...EMPTY_DATA, ownerId: userId, isLoading: false, isLoadingActivities: false, isLoadingGoals: false, isRefreshing: false });
    },

    loadCached: async () => {
      const owner = get().ownerId;
      if (!owner) return;
      let cached: DashboardCache | undefined;
      try {
        cached = await sync.drafts.get<DashboardCache>(DASHBOARD_CACHE_KEY);
      } catch {
        return;
      }
      if (!cached || cached.userId !== owner || !cached.dashboardData) return;
      // A response from the server may have arrived while the cache was being read.
      if (get().ownerId !== owner || get().dashboardData) return;
      set({
        dashboardData: cached.dashboardData,
        dailyGoals: get().dailyGoals ?? cached.dailyGoals ?? null,
        recentActivities: get().recentActivities.length > 0 ? get().recentActivities : cached.recentActivities ?? [],
        dataSource: 'saved',
        savedAt: cached.savedAt ?? null,
      });
    },

    fetchDashboardData: async () => {
      const owner = get().ownerId;
      set({ isLoading: true, error: null });
      try {
        const data = await statsService.getDashboardData();
        if (get().ownerId !== owner) return;
        const now = Date.now();
        set({
          dashboardData: data,
          isLoading: false,
          lastRefresh: new Date(now),
          savedAt: now,
          dataSource: 'live',
          error: null,
        });
        persist();
      } catch (error: unknown) {
        if (get().ownerId !== owner) return;
        // No toast: the page shows the last saved data, or an inline retry.
        set({
          error: messageOf(error, 'Your progress could not be loaded.'),
          isLoading: false,
          dataSource: get().dashboardData ? 'saved' : 'none',
        });
      }
    },

    fetchRecentActivities: async (params = {}) => {
      const owner = get().ownerId;
      set({ isLoadingActivities: true, activitiesError: null });
      try {
        const response = await statsService.getRecentActivities(params);
        if (get().ownerId !== owner) return;
        set({
          recentActivities: Array.isArray(response?.activities) ? response.activities : [],
          isLoadingActivities: false,
          activitiesError: null,
        });
        persist();
      } catch (error: unknown) {
        if (get().ownerId !== owner) return;
        set({
          activitiesError: messageOf(error, 'Recent activity could not be loaded.'),
          isLoadingActivities: false,
        });
      }
    },

    fetchDailyGoals: async (date?: string) => {
      const owner = get().ownerId;
      set({ isLoadingGoals: true, goalsError: null });
      try {
        const goals = await statsService.getDailyGoals(date);
        if (get().ownerId !== owner) return;
        set({
          dailyGoals: goals,
          isLoadingGoals: false,
          goalsError: null,
        });
        persist();
      } catch (error: unknown) {
        if (get().ownerId !== owner) return;
        set({
          goalsError: messageOf(error, 'Daily goals could not be loaded.'),
          isLoadingGoals: false,
        });
      }
    },

    updateDailyGoals: async (goals) => {
      try {
        await statsService.updateDailyGoals(goals);
        await get().fetchDailyGoals();
        toast.success('Daily goals updated successfully!');
      } catch (error: unknown) {
        // The student asked for this change, so unlike a background refresh it does report back.
        toast.error(messageOf(error, 'Failed to update daily goals'));
      }
    },

    refreshAll: async () => {
      if (get().isRefreshing) return;
      set({ isRefreshing: true });
      try {
        await Promise.all([
          get().fetchDashboardData(),
          get().fetchRecentActivities({ limit: 10 }),
          get().fetchDailyGoals(),
        ]);
      } finally {
        set({ isRefreshing: false });
      }
    },

    startAutoRefresh: () => {
      clearTimer();
      if (!isHidden()) {
        set({ refreshInterval: setInterval(tick, DASHBOARD_REFRESH_MS) });
      }

      if (typeof document === 'undefined' || visibilityListener) return;
      // A hidden tab stops polling altogether; coming back catches up at once
      // if a refresh was missed, then resumes the schedule.
      visibilityListener = () => {
        if (isHidden()) {
          clearTimer();
          return;
        }
        if (get().refreshInterval) return;
        const last = get().lastRefresh?.getTime() ?? 0;
        if (Date.now() - last >= DASHBOARD_REFRESH_MS) tick();
        set({ refreshInterval: setInterval(tick, DASHBOARD_REFRESH_MS) });
      };
      document.addEventListener('visibilitychange', visibilityListener);
    },

    stopAutoRefresh: () => {
      clearTimer();
      if (visibilityListener && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', visibilityListener);
      }
      visibilityListener = null;
    },

    clearError: () => {
      set({ error: null, activitiesError: null, goalsError: null });
    },
  };
});

// Signing out empties the store, so the next student on this browser never
// sees the previous one's numbers, and stops the polling that belonged to them.
registerResettable(() => {
  const state = useDashboardStore.getState();
  state.stopAutoRefresh();
  state.setAccount(null);
});
