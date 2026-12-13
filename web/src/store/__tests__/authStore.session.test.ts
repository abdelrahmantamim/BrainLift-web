import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';

const syncMock = vi.hoisted(() => ({
  start: vi.fn(async (_userId: string) => {}),
  stop: vi.fn(async (_options?: { flushTimeoutMs?: number }) => {}),
  requestSync: vi.fn(),
}));
const toastMock = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() });
  return toast;
});

vi.mock('@/sync', () => ({ sync: syncMock }));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('@/services/notification.service', () => ({ notificationService: { init: vi.fn(async () => {}) } }));
vi.mock('@/utils/analytics', () => ({ trackEvent: vi.fn() }));

let server: AuthTestServer;
const navigate = vi.fn();

/** A fresh copy of the app's auth modules, as on a page load, reading whatever is in storage now. */
async function loadApp() {
  vi.resetModules();
  const api = (await import('@/services/api')).default;
  api.defaults.adapter = server.axiosAdapter;
  const { setAppNavigator } = await import('@/lib/authNavigation');
  setAppNavigator(navigate);
  const { useAuthStore } = await import('@/store/authStore');
  return useAuthStore;
}

/** Leaves the browser exactly as a previous visit by `accountId` would have. */
async function previousVisit(accountId: string): Promise<string> {
  const store = await loadApp();
  const account = server.account(accountId)!;
  await store.getState().login({ email: account.email, password: account.password });
  await flush();
  return localStorage.getItem('authToken')!;
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'user-a', tier: 'premium', studentType: 'college' });
  server.addAccount({ id: 'user-b', tier: 'free', studentType: 'adult' });
  vi.stubGlobal('fetch', server.fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('app start with a stored session', () => {
  it('opens the app at once when offline: session, token and user are kept and sync starts', async () => {
    const token = await previousVisit('user-a');
    vi.clearAllMocks();
    server.state.online = false;

    const store = await loadApp();

    // Before anything is awaited the app already knows who is signed in.
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().isCheckingAuth).toBe(false);
    expect(store.getState().user?.id).toBe('user-a');

    await store.getState().checkAuth();
    await flush();

    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().user?.id).toBe('user-a');
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}').id).toBe('user-a');
    expect(syncMock.start).toHaveBeenCalledTimes(1);
    expect(syncMock.start).toHaveBeenCalledWith('user-a');
    expect(syncMock.stop).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not wait for the server: checkAuth resolves while the session check is still hanging', async () => {
    await previousVisit('user-a');
    vi.clearAllMocks();
    let release!: () => void;
    server.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const store = await loadApp();
    await store.getState().checkAuth();

    expect(store.getState().isCheckingAuth).toBe(false);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(syncMock.start).toHaveBeenCalledWith('user-a');

    release();
    await flush();
    expect(store.getState().isAuthenticated).toBe(true);
  });

  it('uses the tier remembered for this user when the subscription request fails', async () => {
    await previousVisit('user-a');
    expect(localStorage.getItem('brainlift:user:user-a:tier')).toBe('premium');
    server.state.online = false;

    const store = await loadApp();
    expect(store.getState().tier).toBe('premium');

    await store.getState().checkAuth();
    await flush();

    expect(store.getState().tier).toBe('premium');
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it.each([500, 503])('keeps the session when the server answers %i', async (status) => {
    const token = await previousVisit('user-a');
    vi.clearAllMocks();
    server.state.status = status;

    const store = await loadApp();
    await store.getState().checkAuth();
    await store.getState().revalidate();
    await flush();

    expect(store.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem('authToken')).toBe(token);
    expect(syncMock.stop).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('ends the session once, through logout, when the server definitely rejects it', async () => {
    const token = await previousVisit('user-a');
    vi.clearAllMocks();
    server.revoke(token);
    const requestsBefore = server.requests.length;

    const store = await loadApp();
    await store.getState().checkAuth();
    await store.getState().revalidate();
    await flush();

    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().user).toBeNull();
    expect(store.getState().signOutReason).toBe('expired');
    expect(localStorage.getItem('authToken')).toBeNull();
    expect(localStorage.getItem('user_data')).toBeNull();
    // Unsent work is kept: sync is stopped without waiting to flush.
    expect(syncMock.stop).toHaveBeenCalledTimes(1);
    expect(syncMock.stop).toHaveBeenCalledWith({ flushTimeoutMs: 0 });
    // One message, and no pointless server sign-out for a session that is already gone.
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith('Your session has expired. Please sign in again.', { id: 'session-expired' });
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(server.requests.slice(requestsBefore).some((request) => request.path === '/auth/sign-out')).toBe(false);
    // ProtectedRoute, not the store, sends the student to sign-in (and remembers the page).
    expect(navigate).not.toHaveBeenCalled();
  });

  it('re-checks quietly when the connection returns, and only then acts on a rejection', async () => {
    const token = await previousVisit('user-a');
    vi.clearAllMocks();
    server.state.online = false;
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();
    expect(store.getState().isAuthenticated).toBe(true);

    // Back online, session still fine.
    server.state.online = true;
    await store.getState().revalidate();
    expect(store.getState().isAuthenticated).toBe(true);
    expect(toastMock).not.toHaveBeenCalled();

    // Later the server ends the session.
    server.revoke(token);
    await store.getState().revalidate();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().signOutReason).toBe('expired');
  });

  it('picks up profile changes made on another device', async () => {
    await previousVisit('user-a');
    server.account('user-a')!.studentType = 'adult';
    server.account('user-a')!.name = 'Ada';

    const store = await loadApp();
    await store.getState().checkAuth();
    await store.getState().revalidate();

    expect(store.getState().user).toMatchObject({ id: 'user-a', name: 'Ada', studentType: 'adult', student_type: 'adult' });
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}')).toMatchObject({ name: 'Ada', student_type: 'adult' });
  });

  it('ignores a late answer about a student who has since signed out', async () => {
    const tokenA = await previousVisit('user-a');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();

    // A session check for A is in flight…
    let release!: () => void;
    server.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = store.getState().revalidate();
    await flush();

    // …while A signs out and B signs in on this browser.
    server.state.gate = null;
    await store.getState().logout();
    const b = server.account('user-b')!;
    await store.getState().login({ email: b.email, password: b.password });
    server.revoke(tokenA);

    release();
    await check;
    await flush();

    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().user?.id).toBe('user-b');
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}').id).toBe('user-b');
  });
});

describe('app start with nothing stored', () => {
  it('goes public immediately after a sign-out on this browser, without asking the server', async () => {
    await previousVisit('user-a');
    const first = await loadApp();
    await first.getState().logout();
    const requestsBefore = server.requestsTo('/auth/get-session').length;

    const store = await loadApp();
    expect(store.getState().isCheckingAuth).toBe(false);
    await store.getState().checkAuth();

    expect(store.getState().isAuthenticated).toBe(false);
    expect(server.requestsTo('/auth/get-session').length).toBe(requestsBefore);
    expect(syncMock.start).toHaveBeenCalledTimes(1); // only A's original sign-in
  });

  it('waits briefly for the server on a first visit, then shows the public route', async () => {
    const store = await loadApp();
    expect(store.getState().isCheckingAuth).toBe(true);

    await store.getState().checkAuth();

    expect(store.getState().isCheckingAuth).toBe(false);
    expect(store.getState().isAuthenticated).toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(syncMock.start).not.toHaveBeenCalled();
  });

  it('gives up after a short timeout when the server does not answer', async () => {
    vi.useFakeTimers();
    server.fetchMock.mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const store = await loadApp();
    const started = store.getState().checkAuth();
    await vi.advanceTimersByTimeAsync(2900);
    expect(store.getState().isCheckingAuth).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    await started;

    expect(store.getState().isCheckingAuth).toBe(false);
    expect(store.getState().isAuthenticated).toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('goes public at once when offline on a first visit', async () => {
    server.state.online = false;

    const store = await loadApp();
    await store.getState().checkAuth();

    expect(store.getState().isCheckingAuth).toBe(false);
    expect(store.getState().isAuthenticated).toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});

describe('subscription tier', () => {
  it('keeps the last known tier on a failed refresh instead of falling to the paywall', async () => {
    await previousVisit('user-a');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();
    expect(store.getState().tier).toBe('premium');

    server.state.online = false;
    expect(await store.getState().refreshTier()).toBe('premium');
    server.state.online = true;
    server.state.status = 503;
    vi.useFakeTimers();
    const refreshing = store.getState().refreshTier();
    await vi.advanceTimersByTimeAsync(2500);
    expect(await refreshing).toBe('premium');

    expect(store.getState().tier).toBe('premium');
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("never applies one student's tier answer to the next student", async () => {
    await previousVisit('user-a');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();

    let release!: () => void;
    server.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pendingForA = store.getState().refreshTier();
    await flush();
    server.state.gate = null;

    await store.getState().logout();
    release();
    await pendingForA;

    expect(store.getState().tier).toBeNull();
    expect(localStorage.getItem('brainlift:user:user-a:tier')).toBeNull();
  });

  it('starts sync at once when a free account becomes a subscriber, and only then', async () => {
    await previousVisit('user-b');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();
    expect(store.getState().tier).toBe('free');

    // Still free: the server would refuse the sync again, so nothing is asked for.
    syncMock.requestSync.mockClear();
    expect(await store.getState().refreshTier()).toBe('free');
    expect(syncMock.requestSync).not.toHaveBeenCalled();

    server.account('user-b')!.tier = 'premium';
    expect(await store.getState().refreshTier()).toBe('premium');
    expect(syncMock.requestSync).toHaveBeenCalledTimes(1);

    // Already a subscriber: sync runs by itself, a refresh adds nothing.
    expect(await store.getState().refreshTier()).toBe('premium');
    expect(syncMock.requestSync).toHaveBeenCalledTimes(1);
  });
});

describe('another tab changes who is signed in', () => {
  it('drops the previous student and starts sync for the new one', async () => {
    await previousVisit('user-a');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();
    vi.clearAllMocks();

    // Another tab: A signs out, B signs in. This tab only sees storage change.
    localStorage.setItem('authToken', 'token-from-other-tab');
    localStorage.setItem('user_data', JSON.stringify({ id: 'user-b', email: 'user-b@example.com', username: 'user-b', studentType: 'adult', createdAt: '2026-01-01T00:00:00.000Z' }));
    await store.getState().syncWithStorage();

    expect(store.getState().user?.id).toBe('user-b');
    expect(store.getState().token).toBe('token-from-other-tab');
    expect(syncMock.stop).toHaveBeenCalledWith({ flushTimeoutMs: 0 });
    expect(syncMock.start).toHaveBeenCalledTimes(1);
    expect(syncMock.start).toHaveBeenCalledWith('user-b');
    expect(syncMock.stop.mock.invocationCallOrder[0]).toBeLessThan(syncMock.start.mock.invocationCallOrder[0]);
  });

  it('signs this tab out when another tab signed out', async () => {
    await previousVisit('user-a');
    const store = await loadApp();
    await store.getState().checkAuth();
    await flush();
    vi.clearAllMocks();

    localStorage.removeItem('authToken');
    localStorage.removeItem('user_data');
    await store.getState().syncWithStorage();

    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().user).toBeNull();
    expect(syncMock.stop).toHaveBeenCalledTimes(1);
    expect(syncMock.start).not.toHaveBeenCalled();
  });
});
