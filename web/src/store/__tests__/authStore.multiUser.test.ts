import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';

/**
 * Several students on one browser (docs/OFFLINE_SYNC.md §9).
 *
 * `@/sync` is replaced by a small stand-in with the one property that
 * matters here: every user id has its own database, `start(id)` opens it and
 * sends whatever is waiting when online, `stop()` closes it and keeps what
 * could not be sent.
 */
const fakeSync = vi.hoisted(() => {
  interface Database {
    outbox: string[];
    cached: string[];
  }
  const databases = new Map<string, Database>();
  const sent: Array<{ userId: string; item: string }> = [];
  const state = { online: true, open: null as string | null };

  const flush = () => {
    if (!state.open || !state.online) return;
    const database = databases.get(state.open)!;
    database.outbox.splice(0).forEach((item) => sent.push({ userId: state.open!, item }));
  };

  return {
    databases,
    sent,
    state,
    reset() {
      databases.clear();
      sent.length = 0;
      state.online = true;
      state.open = null;
    },
    /** What a screen would show right now. */
    visible(): string[] {
      if (!state.open) return [];
      const database = databases.get(state.open)!;
      return [...database.cached, ...database.outbox];
    },
    /** A change made on a screen: durable locally, waiting to be sent. */
    write(item: string) {
      if (!state.open) throw new Error('No database is open');
      databases.get(state.open)!.outbox.push(item);
    },
    sync: {
      start: vi.fn(async (userId: string) => {
        if (!databases.has(userId)) databases.set(userId, { outbox: [], cached: [] });
        state.open = userId;
        flush();
      }),
      stop: vi.fn(async (_options?: { flushTimeoutMs?: number }) => {
        flush();
        if (state.open) databases.get(state.open)!.cached = [];
        state.open = null;
      }),
      requestSync: vi.fn(),
    },
  };
});

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));

vi.mock('@/sync', () => ({ sync: fakeSync.sync }));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('@/services/notification.service', () => ({ notificationService: { init: vi.fn(async () => {}) } }));
vi.mock('@/utils/analytics', () => ({ trackEvent: vi.fn() }));

let server: AuthTestServer;
const navigate = vi.fn();

async function loadApp() {
  vi.resetModules();
  const api = (await import('@/services/api')).default;
  api.defaults.adapter = server.axiosAdapter;
  const { setAppNavigator } = await import('@/lib/authNavigation');
  setAppNavigator(navigate);
  const { useAuthStore } = await import('@/store/authStore');
  const { queryClient } = await import('@/lib/queryClient');
  const { registerResettable } = await import('@/store/resetRegistry');
  const { useChatContextStore } = await import('@/store/chatContextStore');
  const { useLimitModalStore } = await import('@/store/limitModalStore');
  const limits = await import('@/utils/limits');
  const userStorage = await import('@/lib/userStorage');
  return { store: useAuthStore, queryClient, registerResettable, useChatContextStore, useLimitModalStore, limits, userStorage, api };
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function goOffline() {
  server.state.online = false;
  fakeSync.state.online = false;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
}

function goOnline() {
  server.state.online = true;
  fakeSync.state.online = true;
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
}

/**
 * Every localStorage key that mentions `needle`. The queued server sign-out
 * is left out: it holds only the old session token (which in these tests
 * happens to contain the account id) and is asserted on its own.
 */
function storageKeysContaining(needle: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i)!;
    if (key === 'brainlift:pending-signout') continue;
    if (key.includes(needle) || (localStorage.getItem(key) ?? '').includes(needle)) keys.push(key);
  }
  return keys;
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeSync.reset();
  localStorage.clear();
  sessionStorage.clear();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'student-a', tier: 'premium', studentType: 'college' });
  server.addAccount({ id: 'student-b', tier: 'ultra', studentType: 'adult' });
  vi.stubGlobal('fetch', server.fetchMock);
  goOnline();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('two students, one browser', () => {
  it('keeps A\'s unsent work through an offline sign-out, shows B nothing of A, and sends A\'s work when A returns', async () => {
    const app = await loadApp();
    const { store, queryClient, registerResettable, useChatContextStore, useLimitModalStore, limits, userStorage } = app;
    const a = server.account('student-a')!;
    const b = server.account('student-b')!;

    // A screen-level store owned by another part of the app, registered the documented way.
    let dashboard: { owner: string | null } = { owner: null };
    registerResettable(() => {
      dashboard = { owner: null };
    });

    // ── A signs in with a password and uses the app ──────────────────────
    await store.getState().login({ email: a.email, password: a.password });
    await flush();
    expect(fakeSync.sync.start).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.start).toHaveBeenLastCalledWith('student-a');
    const tokenA = localStorage.getItem('authToken')!;

    dashboard = { owner: 'student-a' };
    queryClient.setQueryData(['files'], [{ id: 'f1', name: "A's notes.pdf" }]);
    queryClient.setQueryData(['chat', 'conversations'], [{ id: 'c1', title: "A's chat" }]);
    useChatContextStore.getState().addFiles([{ id: 'f1', name: "A's notes.pdf" } as never]);
    useLimitModalStore.getState().open({ limitType: 'quiz', used: 5, total: 5, placement: 'test' });
    await limits.refreshLimits();
    userStorage.setUserItem('lastKnownLevel', '7');
    expect(localStorage.getItem('brainlift:user:student-a:tier')).toBe('premium');
    expect(localStorage.getItem('brainlift:user:student-a:subscription')).toContain('premium');
    // Leftovers from an older build that every account used to share.
    localStorage.setItem('server_subscription_cache', JSON.stringify({ tier: 'premium' }));
    localStorage.setItem('lastKnownLevel', '7');
    localStorage.setItem('lastKnownAchievements', '["first_quiz"]');

    // ── A loses the connection, keeps working, then signs out ────────────
    goOffline();
    fakeSync.write("A's new deck");
    fakeSync.write("A's review of card 3");
    expect(fakeSync.visible()).toEqual(["A's new deck", "A's review of card 3"]);

    await store.getState().logout();

    // Signed out, although the server could not be told.
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().user).toBeNull();
    expect(store.getState().token).toBeNull();
    expect(store.getState().tier).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true });
    // Sync was stopped (with a bounded flush) before anything was cleared.
    expect(fakeSync.sync.stop).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.stop.mock.calls[0][0]?.flushTimeoutMs).toBeGreaterThan(0);
    // Nothing of A is left in memory…
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(dashboard.owner).toBeNull();
    expect(useLimitModalStore.getState().isOpen).toBe(false);
    await flush();
    expect(useChatContextStore.getState().contextFiles).toEqual([]);
    // …or in localStorage, apart from the queued server sign-out.
    expect(localStorage.getItem('authToken')).toBeNull();
    expect(localStorage.getItem('user_data')).toBeNull();
    expect(localStorage.getItem('server_subscription_cache')).toBeNull();
    expect(localStorage.getItem('lastKnownLevel')).toBeNull();
    expect(localStorage.getItem('lastKnownAchievements')).toBeNull();
    expect(storageKeysContaining('student-a')).toEqual([]);
    expect(JSON.parse(localStorage.getItem('brainlift:pending-signout') ?? '[]')).toEqual([tokenA]);
    // …and nothing was lost or sent: A's work waits in A's own database.
    expect(fakeSync.databases.get('student-a')!.outbox).toEqual(["A's new deck", "A's review of card 3"]);
    expect(fakeSync.sent).toEqual([]);
    expect(fakeSync.visible()).toEqual([]);

    // ── The connection returns and B signs in on the same browser ────────
    goOnline();
    fakeSync.sync.start.mockClear();
    await store.getState().login({ email: b.email, password: b.password });
    await flush();

    expect(fakeSync.sync.start).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.start).toHaveBeenCalledWith('student-b');
    expect(fakeSync.sync.start.mock.calls.flat()).not.toContain('student-a');
    expect(store.getState().user?.id).toBe('student-b');
    expect(store.getState().tier).toBe('ultra');
    // B sees none of A's data, anywhere.
    expect(fakeSync.visible()).toEqual([]);
    expect(queryClient.getQueryData(['files'])).toBeUndefined();
    expect(queryClient.getQueryData(['chat', 'conversations'])).toBeUndefined();
    expect(useChatContextStore.getState().contextFiles).toEqual([]);
    expect(storageKeysContaining('student-a')).toEqual([]);
    expect(storageKeysContaining("A's")).toEqual([]);
    expect(userStorage.getUserItem('lastKnownLevel')).toBeNull();
    // B's session never sent A's work.
    expect(fakeSync.sent).toEqual([]);
    expect(fakeSync.databases.get('student-a')!.outbox).toHaveLength(2);

    // B's own data does not leak into the limits check either.
    const limitsForB = await limits.refreshLimits();
    expect(limitsForB?.tier).toBe('ultra');

    // The sign-out A could not deliver is delivered now; B's session is untouched.
    const { authService } = await import('@/services/auth.service');
    await authService.flushPendingSignOuts();
    expect(server.hasSession(tokenA)).toBe(false);
    expect(server.hasSession(localStorage.getItem('authToken')!)).toBe(true);
    expect(localStorage.getItem('brainlift:pending-signout')).toBeNull();

    // ── B makes a change and signs out online ────────────────────────────
    fakeSync.write("B's quiz attempt");
    const tokenB = localStorage.getItem('authToken')!;
    await store.getState().logout();

    expect(fakeSync.sent).toEqual([{ userId: 'student-b', item: "B's quiz attempt" }]);
    expect(server.hasSession(tokenB)).toBe(false);
    expect(storageKeysContaining('student-b')).toEqual([]);

    // ── A comes back, this time through Google ───────────────────────────
    fakeSync.sync.start.mockClear();
    const code = server.issueOAuthCode('student-a');
    await store.getState().completeOAuthSignIn(code);
    await flush();

    expect(fakeSync.sync.start).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.start).toHaveBeenCalledWith('student-a');
    expect(store.getState().user?.id).toBe('student-a');
    // A's offline work is finally sent — under A's id, by A's session.
    expect(fakeSync.sent).toEqual([
      { userId: 'student-b', item: "B's quiz attempt" },
      { userId: 'student-a', item: "A's new deck" },
      { userId: 'student-a', item: "A's review of card 3" },
    ]);
    expect(fakeSync.databases.get('student-a')!.outbox).toEqual([]);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('sends A\'s work when A returns with a password as well', async () => {
    const { store } = await loadApp();
    const a = server.account('student-a')!;

    await store.getState().login({ email: a.email, password: a.password });
    goOffline();
    fakeSync.write("A's edit");
    await store.getState().logout();
    goOnline();

    await store.getState().login({ email: a.email, password: a.password });
    await flush();

    expect(fakeSync.sync.start).toHaveBeenLastCalledWith('student-a');
    expect(fakeSync.sent).toEqual([{ userId: 'student-a', item: "A's edit" }]);
  });

  it('sends A\'s work after a reload restores A\'s session', async () => {
    const first = await loadApp();
    const a = server.account('student-a')!;
    await first.store.getState().login({ email: a.email, password: a.password });
    goOffline();
    fakeSync.write("A's edit");
    // The tab is closed while offline (no sign-out), then reopened online.
    fakeSync.state.open = null;
    goOnline();

    const reopened = await loadApp();
    await reopened.store.getState().checkAuth();
    await flush();

    expect(fakeSync.sync.start).toHaveBeenLastCalledWith('student-a');
    expect(fakeSync.sent).toEqual([{ userId: 'student-a', item: "A's edit" }]);
  });

  it('puts the previous student away first when a different one signs in without a sign-out', async () => {
    const { store, queryClient } = await loadApp();
    const a = server.account('student-a')!;
    await store.getState().login({ email: a.email, password: a.password });
    await flush();
    queryClient.setQueryData(['files'], [{ id: 'f1' }]);
    fakeSync.state.online = false;
    fakeSync.write("A's edit");
    fakeSync.state.online = true;
    fakeSync.sync.start.mockClear();
    fakeSync.sync.stop.mockClear();

    // B arrives through the OAuth callback while A is still signed in.
    await store.getState().completeOAuthSignIn(server.issueOAuthCode('student-b'));
    await flush();

    expect(fakeSync.sync.stop).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.start).toHaveBeenCalledTimes(1);
    expect(fakeSync.sync.start).toHaveBeenCalledWith('student-b');
    expect(fakeSync.sync.stop.mock.invocationCallOrder[0]).toBeLessThan(fakeSync.sync.start.mock.invocationCallOrder[0]);
    expect(store.getState().user?.id).toBe('student-b');
    expect(queryClient.getQueryData(['files'])).toBeUndefined();
    expect(storageKeysContaining('student-a')).toEqual([]);
    expect(fakeSync.sent.every((entry) => entry.userId === 'student-a')).toBe(true);
  });

  it('still signs out when sync cannot be stopped or the server cannot be reached', async () => {
    const { store } = await loadApp();
    const a = server.account('student-a')!;
    await store.getState().login({ email: a.email, password: a.password });
    await flush();
    fakeSync.sync.stop.mockRejectedValueOnce(new Error('database is closing'));
    server.state.online = false; // navigator still reports online: the request itself fails

    await store.getState().logout();

    expect(store.getState().isAuthenticated).toBe(false);
    expect(localStorage.getItem('authToken')).toBeNull();
    expect(JSON.parse(localStorage.getItem('brainlift:pending-signout') ?? '[]')).toHaveLength(1);
    expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true });
  });

  it('takes the session out of storage before the server has ended it, so other tabs never use a dead session', async () => {
    const { store } = await loadApp();
    const a = server.account('student-a')!;
    await store.getState().login({ email: a.email, password: a.password });
    await flush();
    expect(localStorage.getItem('authToken')).toBeTruthy();

    // The server takes its time over the sign-out.
    let release!: () => void;
    server.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const signingOut = store.getState().logout();
    await vi.waitFor(() => expect(server.requestsTo('/auth/sign-out')).toHaveLength(1));

    // Other tabs read storage: for them the student is signed out already.
    expect(localStorage.getItem('authToken')).toBeNull();
    expect(localStorage.getItem('user_data')).toBeNull();

    release();
    server.state.gate = null;
    await signingOut;
    expect(store.getState().isAuthenticated).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true });
  });

  it('runs one sign-out even when two are requested at once', async () => {
    const { store } = await loadApp();
    const a = server.account('student-a')!;
    await store.getState().login({ email: a.email, password: a.password });
    await flush();

    await Promise.all([store.getState().logout(), store.getState().logout(), store.getState().logout({ reason: 'expired' })]);

    expect(fakeSync.sync.stop).toHaveBeenCalledTimes(1);
    expect(server.requestsTo('/auth/sign-out')).toHaveLength(1);
  });
});
