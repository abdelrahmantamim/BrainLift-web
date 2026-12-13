import { useEffect } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';

/**
 * Opening the app — in a new tab, or straight on Settings — signed in, signed
 * out or offline. Each test loads a fresh copy of the app's modules, as a
 * page load does, with whatever the "previous visit" left in storage.
 */
const syncMock = vi.hoisted(() => ({
  start: vi.fn(async (_userId: string) => {}),
  stop: vi.fn(async () => {}),
  requestSync: vi.fn(),
}));
const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));

vi.mock('@/sync', () => ({ sync: syncMock }));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('@/services/notification.service', () => ({ notificationService: { init: vi.fn(async () => {}) } }));
vi.mock('@/utils/analytics', () => ({ trackEvent: vi.fn() }));

let server: AuthTestServer;

async function openTab(path: string) {
  vi.resetModules();
  const helpers = await import('@/test/renderAuthApp');
  const api = (await import('@/services/api')).default;
  const { xpService } = await import('@/services/xp.service');
  const { refreshLimits } = await import('@/utils/limits');
  const { checkCelebrations } = await import('@/utils/celebrationCheck');
  const { useAuthStore } = await import('@/store/authStore');
  api.defaults.adapter = server.axiosAdapter;

  /** Fires what the app shell and the Settings screen fire when they appear. */
  function ScreenWithBackgroundRequests() {
    useEffect(() => {
      void api.get('/notifications/history', { params: { page: 1, limit: 10 } }).catch(() => undefined);
      void api.get('/user/blocklist').catch(() => undefined);
      void api.get('/stats/dashboard').catch(() => undefined);
      void xpService.getProfile().catch(() => undefined);
      void xpService.claimDailyLogin().catch(() => undefined);
      void refreshLimits();
      void checkCelebrations({ showLevelUp: vi.fn(), showAchievement: vi.fn(), showConfetti: vi.fn() });
    }, []);
    return <div data-testid="app-page">settings</div>;
  }

  const view = helpers.renderAuthApp({ entries: [path], bootstrap: true, appPage: <ScreenWithBackgroundRequests /> });
  return { view, useAuthStore, api };
}

/** Leaves storage as an earlier signed-in visit would have. */
async function earlierVisit(accountId: string): Promise<string> {
  vi.resetModules();
  const api = (await import('@/services/api')).default;
  api.defaults.adapter = server.axiosAdapter;
  const { setAppNavigator } = await import('@/lib/authNavigation');
  setAppNavigator(() => {});
  const { useAuthStore } = await import('@/store/authStore');
  const account = server.account(accountId)!;
  await useAuthStore.getState().login({ email: account.email, password: account.password });
  await settle();
  // Flags as fetched on that visit.
  const { featureFlagsService } = await import('@/services/featureFlags.service');
  await featureFlagsService.isWebLoginEnabled();
  return localStorage.getItem('authToken')!;
}

const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

const BACKGROUND_PATHS = ['/notifications/history', '/user/blocklist', '/stats/dashboard', '/xp/profile', '/xp/daily-login', '/user/subscription'];

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'user-a', tier: 'premium', studentType: 'college' });
  vi.stubGlobal('fetch', server.fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('opening the app produces no error toast', () => {
  it('signed in, online, even when every background request fails without a message', async () => {
    const token = await earlierVisit('user-a');
    vi.clearAllMocks();
    BACKGROUND_PATHS.filter((path) => path !== '/user/subscription').forEach((path) => server.state.failing.set(path, 500));

    const { useAuthStore } = await openTab('/settings');

    expect(await screen.findByTestId('app-page')).toBeInTheDocument();
    await settle();
    await waitFor(() => expect(server.requestsTo('/user/blocklist').length).toBeGreaterThan(0));

    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(syncMock.start).toHaveBeenCalledWith('user-a');
  });

  it('signed in, offline: straight into the app with the remembered identity', async () => {
    const token = await earlierVisit('user-a');
    vi.clearAllMocks();
    server.state.online = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    const { useAuthStore } = await openTab('/settings');

    // No waiting screen first: the stored user renders the app immediately.
    expect(screen.getByTestId('app-page')).toBeInTheDocument();
    await settle();

    expect(screen.getByTestId('app-page')).toBeInTheDocument();
    expect(screen.queryByTestId('login-form')).not.toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user?.id).toBe('user-a');
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(syncMock.start).toHaveBeenCalledWith('user-a');
    expect(syncMock.stop).not.toHaveBeenCalled();
  });

  it('signed in while the database behind the API is unavailable (503 everywhere)', async () => {
    const token = await earlierVisit('user-a');
    vi.clearAllMocks();
    server.state.status = 503;

    const { useAuthStore } = await openTab('/settings');

    expect(await screen.findByTestId('app-page')).toBeInTheDocument();
    // Long enough for every bounded 503 retry (0.5 s + 1.5 s) to give up.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2300));
    });

    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(screen.getByTestId('app-page')).toBeInTheDocument();
  }, 10000);

  it('signed out: the sign-in page, and nothing else', async () => {
    await openTab('/settings');

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    await settle();

    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(syncMock.start).not.toHaveBeenCalled();
  });

  it('signed out and offline', async () => {
    server.state.online = false;

    await openTab('/settings');

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    await settle();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('with a session the server has ended: one calm message, one sign-out, then back to the same page after signing in', async () => {
    const token = await earlierVisit('user-a');
    vi.clearAllMocks();
    server.revoke(token);

    const { useAuthStore } = await openTab('/settings');

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    await settle();

    // Many requests failed with 401 at once; the student is told once.
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith('Your session has expired. Please sign in again.', { id: 'session-expired' });
    expect(syncMock.stop).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(localStorage.getItem('authToken')).toBeNull();

    const user = userEvent.setup();
    await user.type(screen.getByTestId('login-email'), 'user-a@example.com');
    await user.type(screen.getByTestId('login-password'), 'Passw0rd!');
    await user.click(screen.getByTestId('login-submit'));

    expect(await screen.findByTestId('app-page')).toHaveTextContent('settings');
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});

describe('app-level session upkeep', () => {
  it('re-validates quietly when the connection returns', async () => {
    const token = await earlierVisit('user-a');
    vi.clearAllMocks();
    server.state.online = false;
    const { useAuthStore } = await openTab('/dashboard');
    await settle();
    const checksWhileOffline = server.requestsTo('/auth/get-session').length;

    server.state.online = true;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await settle();

    expect(server.requestsTo('/auth/get-session').length).toBe(checksWhileOffline + 1);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(toastMock).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('follows a sign-out made in another tab', async () => {
    await earlierVisit('user-a');
    vi.clearAllMocks();
    const { useAuthStore } = await openTab('/dashboard');
    await settle();

    localStorage.removeItem('authToken');
    localStorage.removeItem('user_data');
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'authToken', newValue: null }));
    });
    await settle();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    expect(syncMock.stop).toHaveBeenCalledTimes(1);
  });
});
