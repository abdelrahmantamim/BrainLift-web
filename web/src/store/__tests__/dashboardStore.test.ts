import { describe, it, expect, vi, beforeEach } from 'vitest';
import toast from 'react-hot-toast';
import type { DashboardData, DailyGoals } from '@/services/stats.service';

const env = vi.hoisted(() => ({
  drafts: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
  stats: {
    getDashboardData: vi.fn(),
    getRecentActivities: vi.fn(),
    getDailyGoals: vi.fn(),
    updateDailyGoals: vi.fn(),
  },
}));

vi.mock('@/sync', () => ({ sync: { drafts: env.drafts } }));
vi.mock('@/services/stats.service', () => ({ statsService: env.stats }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { DASHBOARD_CACHE_KEY, DASHBOARD_REFRESH_MS, useDashboardStore } from '../dashboardStore';
import { resetAllStores } from '../resetRegistry';

const DATA = { user: { id: 'user-1', name: 'Jordan', email: 'jordan@example.com' }, currentStats: { totalQuizzes: 12 } } as DashboardData;
const GOALS = { goalDate: '2026-03-05', completionPercentage: 40 } as DailyGoals;

const state = () => useDashboardStore.getState();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('dashboardStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const method of [...Object.values(env.stats), ...Object.values(env.drafts)]) method.mockReset();
    env.drafts.get.mockResolvedValue(undefined);
    env.drafts.set.mockResolvedValue(undefined);
    env.stats.getDashboardData.mockResolvedValue(DATA);
    env.stats.getRecentActivities.mockResolvedValue({ activities: [], total: 0 });
    env.stats.getDailyGoals.mockResolvedValue(GOALS);
    state().stopAutoRefresh();
    state().setAccount(null);
    useDashboardStore.setState({ isRefreshing: false });
    state().setAccount('user-1');
  });

  it('polls every 30 seconds and caches under the agreed key', () => {
    expect(DASHBOARD_REFRESH_MS).toBe(30_000);
    expect(DASHBOARD_CACHE_KEY).toBe('dashboard-cache');
  });

  it('marks fetched data live and writes it to the cache with its owner', async () => {
    await state().fetchDashboardData();

    expect(state().dataSource).toBe('live');
    expect(state().dashboardData).toBe(DATA);
    expect(env.drafts.set).toHaveBeenCalledWith(
      DASHBOARD_CACHE_KEY,
      expect.objectContaining({ userId: 'user-1', dashboardData: DATA, savedAt: expect.any(Number) }),
    );
  });

  it('restores the cached copy as saved data, only for its owner', async () => {
    env.drafts.get.mockResolvedValue({ userId: 'user-1', savedAt: 1234, dashboardData: DATA, dailyGoals: GOALS, recentActivities: [] });

    await state().loadCached();

    expect(state()).toMatchObject({ dataSource: 'saved', savedAt: 1234, dashboardData: DATA, dailyGoals: GOALS });

    state().setAccount('user-2');
    await state().loadCached();

    expect(state()).toMatchObject({ dataSource: 'none', dashboardData: null, dailyGoals: null });
  });

  it('does not let a late cache read replace data that already arrived from the server', async () => {
    const read = deferred<unknown>();
    env.drafts.get.mockReturnValue(read.promise);
    const loading = state().loadCached();

    await state().fetchDashboardData();
    read.resolve({ userId: 'user-1', savedAt: 1, dashboardData: { ...DATA, currentStats: { totalQuizzes: 1 } }, dailyGoals: null, recentActivities: [] });
    await loading;

    expect(state().dataSource).toBe('live');
    expect(state().dashboardData).toBe(DATA);
  });

  it.each([
    ['a missing cache', undefined],
    ['a cache without a payload', { userId: 'user-1', savedAt: 1, dashboardData: null }],
    ['something that is not a cache', 'corrupted'],
  ])('ignores %s', async (_label, cached) => {
    env.drafts.get.mockResolvedValue(cached);

    await expect(state().loadCached()).resolves.toBeUndefined();

    expect(state().dataSource).toBe('none');
  });

  it('survives a cache that cannot be read or written', async () => {
    env.drafts.get.mockRejectedValue(new Error('IndexedDB is not available'));
    env.drafts.set.mockRejectedValue(new Error('IndexedDB is not available'));

    await expect(state().loadCached()).resolves.toBeUndefined();
    await expect(state().fetchDashboardData()).resolves.toBeUndefined();

    expect(state().dataSource).toBe('live');
  });

  it('records a failed fetch without a toast and keeps what it had as saved data', async () => {
    await state().fetchDashboardData();
    env.stats.getDashboardData.mockRejectedValue({ response: { status: 500, data: { error: { message: 'Server busy' } } } });

    await state().fetchDashboardData();

    expect(state()).toMatchObject({ dataSource: 'saved', dashboardData: DATA, error: 'Server busy', isLoading: false });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('never throws from refreshAll, whatever fails', async () => {
    env.stats.getDashboardData.mockRejectedValue(new Error('Network Error'));
    env.stats.getRecentActivities.mockRejectedValue(new Error('Network Error'));
    env.stats.getDailyGoals.mockRejectedValue(new Error('Network Error'));

    await expect(state().refreshAll()).resolves.toBeUndefined();

    expect(state()).toMatchObject({ isRefreshing: false, dataSource: 'none' });
    expect(state().activitiesError).toBeTruthy();
    expect(state().goalsError).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not start a second refresh while one is running', async () => {
    const request = deferred<DashboardData>();
    env.stats.getDashboardData.mockReturnValue(request.promise);

    const first = state().refreshAll();
    const second = state().refreshAll();
    request.resolve(DATA);
    await Promise.all([first, second]);

    expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
  });

  it('throws away an answer that arrives after another student signed in', async () => {
    const request = deferred<DashboardData>();
    env.stats.getDashboardData.mockReturnValue(request.promise);
    const fetching = state().fetchDashboardData();

    state().setAccount('user-2');
    request.resolve(DATA);
    await fetching;

    expect(state().dashboardData).toBeNull();
    expect(state().ownerId).toBe('user-2');
    expect(env.drafts.set).not.toHaveBeenCalled();
  });

  it('is emptied and stops polling on sign-out', async () => {
    await state().refreshAll();
    state().startAutoRefresh();
    expect(state().refreshInterval).not.toBeNull();

    resetAllStores();

    expect(state()).toMatchObject({ ownerId: null, dashboardData: null, dailyGoals: null, dataSource: 'none', refreshInterval: null });
    expect(state().recentActivities).toEqual([]);
  });

  it('does report back when the student changes the daily goals', async () => {
    await state().updateDailyGoals({ quizzes: 3 });
    expect(env.stats.updateDailyGoals).toHaveBeenCalledWith({ quizzes: 3 });
    expect(toast.success).toHaveBeenCalledTimes(1);

    env.stats.updateDailyGoals.mockRejectedValue({ response: { status: 400, data: { error: 'Goals must be positive' } } });
    await state().updateDailyGoals({ quizzes: -1 });
    expect(toast.error).toHaveBeenCalledWith('Goals must be positive');
  });
});
