import { create } from 'zustand';
import { authService, needsStudyLevel } from '@/services/auth.service';
import type { LoginCredentials, OAuthNotice, OAuthProvider, RegisterData, User } from '@/services/auth.service';
import api from '@/services/api';
import toast from 'react-hot-toast';
import { notificationService } from '@/services/notification.service';
import { sync } from '@/sync';
import { queryClient } from '@/lib/queryClient';
import { resetAllStores } from '@/store/resetRegistry';
import { clearLegacySharedKeys, clearUserStorage, getUserItem, setUserItem } from '@/lib/userStorage';
import { clearIntendedPath, navigateTo } from '@/lib/authNavigation';
import { SESSION_EXPIRED_MESSAGE, describeApiError } from '@/lib/apiErrors';
import { AUTH_NOTICE_KEY, OAUTH_PROVIDER_KEY } from '@/config/constants';

export type SubscriptionTier = 'free' | 'premium' | 'ultra' | null;

/** Why the last sign-out happened: the student asked for it, or the server ended the session. */
export type SignOutReason = 'user' | 'expired';

export interface LogoutOptions {
  /** `'expired'` when the server rejected the session (HTTP 401). Default `'user'`. */
  reason?: SignOutReason;
  /** How long to keep trying to send unsent work before signing out. */
  flushTimeoutMs?: number;
}

/** A message shown once after sign-in, until dismissed. */
export interface AuthNotice {
  kind: OAuthNotice;
  provider: OAuthProvider | null;
}

interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  /**
   * True only while a start with no stored session is asking the server
   * whether a session exists. A start with a stored user never waits.
   */
  isCheckingAuth: boolean;
  tier: SubscriptionTier;
  /** Set by logout(), cleared when a sign-in page is shown or someone signs in. */
  signOutReason: SignOutReason | null;
  notice: AuthNotice | null;

  // Actions
  login: (credentials: LoginCredentials) => Promise<void>;
  register: (data: RegisterData) => Promise<void>;
  /** Finishes a Google/Apple sign-in with the one-time code from `/auth/callback`. */
  completeOAuthSignIn: (code: string) => Promise<{ user: User; isNewUser: boolean }>;
  /** The only way to sign out. Keeps unsent work for the user; clears everything else. */
  logout: (options?: LogoutOptions) => Promise<void>;
  /** App start: restores the stored session without waiting for the network. */
  checkAuth: () => Promise<void>;
  /** Asks the server about the session in the background; only a definite "no" ends it. */
  revalidate: () => Promise<void>;
  /** Another tab signed in or out: make this tab match what is stored. */
  syncWithStorage: () => Promise<void>;
  updateProfile: (updates: Partial<User>, options?: { silent?: boolean }) => Promise<void>;
  refreshTier: () => Promise<SubscriptionTier>;
  clearSignOutReason: () => void;
  dismissNotice: () => void;
}

const TIER_STORAGE_NAME = 'tier';
const DEFAULT_FLUSH_TIMEOUT_MS = 4000;
const TIERS: readonly string[] = ['free', 'premium', 'ultra'];

function readCachedTier(userId: string): SubscriptionTier {
  const value = getUserItem(TIER_STORAGE_NAME, userId);
  return value && TIERS.includes(value) ? (value as SubscriptionTier) : null;
}

async function fetchTier(): Promise<SubscriptionTier> {
  try {
    // Background check: a failure keeps the last known tier and says nothing.
    const res = await api.get('/user/subscription', { silent: true, timeout: 8000 });
    const tier = (res.data?.tier as SubscriptionTier) || 'free';
    return tier;
  } catch {
    return null;
  }
}

function readStoredNotice(): AuthNotice | null {
  try {
    const raw = sessionStorage.getItem(AUTH_NOTICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthNotice> | null;
    if (parsed?.kind !== 'password_reset_required') return null;
    return { kind: parsed.kind, provider: parsed.provider === 'google' || parsed.provider === 'apple' ? parsed.provider : null };
  } catch {
    return null;
  }
}

function storeNotice(notice: AuthNotice | null): void {
  try {
    if (notice) sessionStorage.setItem(AUTH_NOTICE_KEY, JSON.stringify(notice));
    else sessionStorage.removeItem(AUTH_NOTICE_KEY);
  } catch {
    /* noop */
  }
}

/** The provider button the visitor clicked before the OAuth round trip. */
function takeOAuthProvider(): OAuthProvider | null {
  try {
    const value = sessionStorage.getItem(OAUTH_PROVIDER_KEY);
    sessionStorage.removeItem(OAUTH_PROVIDER_KEY);
    return value === 'google' || value === 'apple' ? value : null;
  } catch {
    return null;
  }
}

// ── Sync lifecycle ─────────────────────────────────────────────────────────
// start/stop are chained so a stop for one student always completes before
// the start for the next, whatever order the promises settle in.
let syncChain: Promise<void> = Promise.resolve();
let syncUserId: string | null = null;

function startSync(userId: string): void {
  if (syncUserId === userId) return;
  syncUserId = userId;
  syncChain = syncChain
    .then(() => sync.start(userId))
    .catch((error) => {
      console.error('Could not start sync:', error);
    });
}

function stopSync(flushTimeoutMs: number): Promise<void> {
  syncUserId = null;
  const stopped = syncChain
    .then(() => sync.stop({ flushTimeoutMs }))
    .catch((error) => {
      console.error('Could not stop sync cleanly:', error);
    });
  syncChain = stopped;
  // sync.stop bounds its own flush; this cap only guarantees that a stuck
  // database can never make signing out impossible.
  return Promise.race([stopped, new Promise<void>((resolve) => setTimeout(resolve, flushTimeoutMs + 3000))]);
}

/** Forgets everything held in memory for the signed-in user. Storage is untouched. */
function clearMemory(): void {
  try {
    queryClient.clear();
  } catch (error) {
    console.error('Could not clear the query cache:', error);
  }
  resetAllStores();
  // Files attached to the tutor chat belong to the departing user. The store
  // is loaded lazily so this module does not depend on it at start-up.
  void import('@/store/chatContextStore')
    .then(({ useChatContextStore }) => useChatContextStore.getState().clearFiles())
    .catch(() => undefined);
}

/** Removes what is stored on this browser for the session of `user`. Unsent work lives in `@/sync` and is kept. */
function clearStoredSession(user: User | null): void {
  authService.clearToken();
  if (user) clearUserStorage(user.id);
  clearLegacySharedKeys();
}

let bootstrapPromise: Promise<void> | null = null;
let revalidatePromise: Promise<void> | null = null;
let logoutPromise: Promise<void> | null = null;
let storageSyncChain: Promise<void> = Promise.resolve();

const storedUser = authService.getCurrentUser();
const storedToken = authService.getToken();
const hasStoredSession = !!storedUser && !!storedToken;

export const useAuthStore = create<AuthState>((set, get) => {
  /**
   * The one path every successful sign-in takes — password, sign-up, Google,
   * Apple, or a session restored from the server.
   */
  const establishSession = async (user: User, token: string): Promise<void> => {
    const previous = get().user;
    if (previous && previous.id !== user.id) {
      // A different student was still signed in here: put their things away first.
      await stopSync(0);
      clearMemory();
      clearStoredSession(previous);
    }
    clearLegacySharedKeys();
    authService.storeSession(user, token);
    set({
      user,
      token,
      isAuthenticated: true,
      isCheckingAuth: false,
      signOutReason: null,
      tier: readCachedTier(user.id),
    });
    startSync(user.id);
    void notificationService.init();
    // Refresh tier after sign-in (does not block UI; preserves the last known
    // tier on transient failure)
    void get().refreshTier();
  };

  const runLogout = async ({ reason = 'user', flushTimeoutMs }: LogoutOptions): Promise<void> => {
    const { user, token } = get();
    const tokenToRevoke = token ?? authService.getToken();

    set({ isLoading: true });
    try {
      // 1. Send what can be sent. An expired session cannot send anything,
      //    so there is nothing to wait for; the work stays queued for the user.
      await stopSync(flushTimeoutMs ?? (reason === 'expired' ? 0 : DEFAULT_FLUSH_TIMEOUT_MS));

      // 2. Start ending the session on the server (queued for later when
      //    offline). Started before the stored session is touched, because
      //    the request decides from it whether the cookie is still ours.
      const stored = user ?? authService.getCurrentUser();
      const remote =
        reason !== 'expired' && tokenToRevoke ? authService.signOutRemote(tokenToRevoke).catch(() => undefined) : null;

      // 3. Take the session out of storage at once. That is what tells this
      //    student's other tabs; told only after the server has ended the
      //    session, a tab could still use it and be refused as "expired".
      clearStoredSession(stored);
      authService.markSignedOut();
      if (remote) await remote;

      // 4. Forget the user in this tab.
      clearMemory();
      storeNotice(null);
      if (reason === 'user') clearIntendedPath();
      set({
        user: null,
        token: null,
        isAuthenticated: false,
        isCheckingAuth: false,
        tier: null,
        signOutReason: reason,
        notice: null,
      });
    } finally {
      set({ isLoading: false });
    }

    if (reason === 'expired') {
      // ProtectedRoute sends the student to sign-in and remembers the page
      // they were on; someone reading a public page stays where they are.
      toast(SESSION_EXPIRED_MESSAGE, { id: 'session-expired' });
    } else {
      navigateTo('/auth/login', { replace: true });
    }
  };

  return {
    user: hasStoredSession ? storedUser : null,
    token: hasStoredSession ? storedToken : null,
    isAuthenticated: hasStoredSession,
    isLoading: false,
    isCheckingAuth: !hasStoredSession && !authService.wasSignedOut(),
    tier: hasStoredSession && storedUser ? readCachedTier(storedUser.id) : null,
    signOutReason: null,
    notice: readStoredNotice(),

    login: async (credentials) => {
      set({ isLoading: true });
      try {
        const response = await authService.login(credentials);
        await establishSession(response.user, response.token);
        toast.success('Welcome back!');
      } catch (error: unknown) {
        toast.error(describeApiError(error));
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    register: async (data) => {
      set({ isLoading: true });
      try {
        const response = await authService.register(data);
        await establishSession(response.user, response.token);
        toast.success('Account created successfully!');
      } catch (error: unknown) {
        toast.error(describeApiError(error));
        throw error;
      } finally {
        set({ isLoading: false });
      }
    },

    completeOAuthSignIn: async (code) => {
      set({ isLoading: true });
      try {
        // No toast on failure: the callback page explains what went wrong.
        const result = await authService.exchangeOAuthCode(code);
        await establishSession(result.user, result.token);
        const provider = takeOAuthProvider();
        if (result.notice) {
          const notice: AuthNotice = { kind: result.notice, provider };
          storeNotice(notice);
          set({ notice });
        }
        return { user: result.user, isNewUser: result.isNewUser };
      } finally {
        set({ isLoading: false });
      }
    },

    logout: (options = {}) => {
      // Several things can learn at the same moment that a session is over
      // (a failed request, the background check). The first one signs out;
      // the rest find nobody signed in and have nothing to do.
      if (!logoutPromise && !get().isAuthenticated && !authService.getToken()) {
        if ((options.reason ?? 'user') === 'user') navigateTo('/auth/login', { replace: true });
        return Promise.resolve();
      }
      if (!logoutPromise) {
        logoutPromise = runLogout(options).finally(() => {
          logoutPromise = null;
        });
      }
      return logoutPromise;
    },

    checkAuth: () => {
      if (!bootstrapPromise) {
        bootstrapPromise = (async () => {
          void authService.flushPendingSignOuts();

          const { user, token } = get();
          if (user && token) {
            // A stored session opens the app at once, online or not. The
            // server is asked in the background and only its "no" counts.
            set({ isCheckingAuth: false });
            clearLegacySharedKeys();
            startSync(user.id);
            void notificationService.init();
            void get().refreshTier();
            void get().revalidate();
            return;
          }

          if (authService.wasSignedOut()) {
            set({ isCheckingAuth: false });
            return;
          }

          // Nothing stored: the session cookie may still be good (storage was
          // cleared, or this is the first visit). Wait briefly, then give up.
          set({ isCheckingAuth: true });
          const check = await authService.validateSession({ timeoutMs: 3000 });
          if (get().isAuthenticated) return; // someone signed in while we waited
          if (check.status === 'valid') {
            await establishSession(check.user, check.token);
          } else {
            if (check.status === 'invalid') authService.clearToken();
            set({ isCheckingAuth: false });
          }
        })().catch((error) => {
          console.error('checkAuth error:', error);
          set({ isCheckingAuth: false });
        });
      }
      return bootstrapPromise;
    },

    revalidate: () => {
      if (!revalidatePromise) {
        revalidatePromise = (async () => {
          const tokenAtStart = authService.getToken();
          if (!get().isAuthenticated || !tokenAtStart) return;

          const check = await authService.validateSession();
          // The answer is about the token that was sent; ignore it if the
          // student signed out or someone else signed in meanwhile.
          if (authService.getToken() !== tokenAtStart || !get().isAuthenticated) return;

          if (check.status === 'valid') {
            if (check.user.id !== get().user?.id) return;
            authService.storeSession(check.user, check.token);
            set({ user: check.user, token: check.token });
          } else if (check.status === 'invalid') {
            await get().logout({ reason: 'expired' });
          }
          // 'unknown' (offline, timeout, 5xx): keep the session as it is.
        })()
          .catch((error) => {
            console.error('Session check failed:', error);
          })
          .finally(() => {
            revalidatePromise = null;
          });
      }
      return revalidatePromise;
    },

    syncWithStorage: () => {
      storageSyncChain = storageSyncChain
        .then(async () => {
          const nextUser = authService.getCurrentUser();
          const nextToken = authService.getToken();
          const current = get().user;

          if (nextUser && nextToken) {
            if (current?.id === nextUser.id) {
              set({ user: nextUser, token: nextToken });
              return;
            }
            // Another tab signed a different student in. This tab must stop
            // working as the previous one before it makes another request.
            await stopSync(0);
            clearMemory();
            set({
              user: nextUser,
              token: nextToken,
              isAuthenticated: true,
              isCheckingAuth: false,
              signOutReason: null,
              notice: null,
              tier: readCachedTier(nextUser.id),
            });
            startSync(nextUser.id);
            void get().refreshTier();
          } else if (current) {
            // Another tab signed out. Storage is already clean; match it.
            await stopSync(0);
            clearMemory();
            set({ user: null, token: null, isAuthenticated: false, tier: null, signOutReason: 'user', notice: null });
          }
        })
        .catch((error) => {
          console.error('Could not follow a sign-in change from another tab:', error);
        });
      return storageSyncChain;
    },

    refreshTier: async () => {
      if (!get().isAuthenticated) return get().tier;
      const userId = get().user?.id;
      const fetched = await fetchTier();
      // The answer belongs to whoever asked; drop it if they have since left.
      if (get().user?.id !== userId) return get().tier;
      // A genuine tier (incl. 'free') is non-null and is written. On a transient
      // error fetchTier returns null — preserve the last known-good tier rather
      // than forcing a paying user to the paywall.
      if (fetched !== null) {
        const wasFree = get().tier === 'free';
        set({ tier: fetched });
        if (userId) setUserItem(TIER_STORAGE_NAME, fetched, userId);
        // The server refuses to sync a free account, which pauses sync. Once
        // the account has a subscription it must start now, not on its timer.
        if (wasFree && fetched !== 'free') sync.requestSync();
        return fetched;
      }
      return get().tier;
    },

    updateProfile: async (updates, options = {}) => {
      const studentType = updates.student_type || updates.studentType;
      // Persist to server first
      try {
        await api.put(
          '/user/profile',
          { name: updates.name, studentType },
          // The message below (or the caller's own) is the only one shown.
          { silent: true },
        );
      } catch (error) {
        // Only the description: the raw error carries the request headers.
        console.error('Failed to update profile on server:', describeApiError(error));
        if (!options.silent) {
          toast.error(describeApiError(error));
        }
        throw error;
      }

      // Then update local state. The study level is kept under both spellings.
      const applied: Partial<User> = { ...updates };
      if (studentType) {
        applied.studentType = studentType;
        applied.student_type = studentType;
      }
      const current = get().user;
      if (!current) return;
      // The Profile page writes some fields (chat background) straight to
      // the stored record; keep them.
      const stored = authService.getCurrentUser();
      const updatedUser = { ...current, ...(stored && stored.id === current.id ? stored : {}), ...applied };
      set({ user: updatedUser });
      authService.storeUser(updatedUser);
    },

    clearSignOutReason: () => {
      if (get().signOutReason !== null) set({ signOutReason: null });
    },

    dismissNotice: () => {
      storeNotice(null);
      set({ notice: null });
    },
  };
});

/** True when the signed-in user still has to choose a study level. */
export function selectNeedsStudyLevel(state: Pick<AuthState, 'user'>): boolean {
  return needsStudyLevel(state.user);
}
