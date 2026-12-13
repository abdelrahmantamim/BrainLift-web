import axios from 'axios';
import type { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { API_BASE_URL, TOKEN_KEY } from '@/config/constants';
import { authService } from '@/services/auth.service';
import type { RefreshResult } from '@/services/auth.service';
import { isLimitReachedCode } from '@/utils/limitCodes';
import { trackEvent } from '@/utils/analytics';
import { NETWORK_ERROR_MESSAGE, SERVICE_UNAVAILABLE_MESSAGE, messageForResponse } from '@/lib/apiErrors';
import toast from 'react-hot-toast';

declare module 'axios' {
  interface AxiosRequestConfig {
    /**
     * `true` — never show the global error toast for this request (the caller
     * shows its own inline state or message).
     * `false` — always show it, even for a GET.
     * Left out — reads (GET/HEAD/OPTIONS) are background work and stay quiet;
     * everything else is something the user just asked for and gets a toast.
     */
    silent?: boolean;
  }
}

type RetriableConfig = InternalAxiosRequestConfig & {
  _retry?: boolean;
  _retryCount503?: number;
};

// Create axios instance
const api: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true, // Important for session cookies
});

// Request interceptor
api.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    // Add Authorization header with Bearer token from localStorage
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }

    // Session cookies will be sent automatically with withCredentials: true
    return config;
  },
  (error: AxiosError) => {
    return Promise.reject(error);
  }
);

const BACKGROUND_METHODS = ['get', 'head', 'options'];

/** Whether the global error toast is suppressed for this request. */
function isSilent(config: RetriableConfig | undefined): boolean {
  if (!config) return true;
  if (typeof config.silent === 'boolean') return config.silent;
  return BACKGROUND_METHODS.includes((config.method ?? '').toLowerCase());
}

// A 401 from these says "wrong password" or "no session yet", never "your
// session ended"; the screens that call them show their own message.
const AUTH_ENDPOINTS = [
  '/auth/session',
  '/auth/get-session',
  '/auth/sign-in',
  '/auth/sign-up',
  '/auth/sign-out',
  '/auth/providers',
  '/oauth/',
];

function isAuthEndpoint(url: string | undefined): boolean {
  return !!url && AUTH_ENDPOINTS.some((path) => url.includes(path));
}

function bearerOf(config: RetriableConfig): string | null {
  const header = config.headers?.Authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
}

// One refresh at a time: every request that hits a 401 while it is running
// waits for the same answer.
let refreshInFlight: Promise<RefreshResult> | null = null;

function refreshSessionOnce(): Promise<RefreshResult> {
  if (!refreshInFlight) {
    refreshInFlight = Promise.resolve()
      .then(() => authService.refreshSession())
      .then((result): RefreshResult => result ?? { status: 'unavailable' })
      .catch((): RefreshResult => ({ status: 'unavailable' }))
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

// Every request that learns the session is over shares one sign-out.
let endingSession: Promise<void> | null = null;

/** The single place a rejected session ends: the store's sign-out path. */
function endExpiredSession(): Promise<void> {
  if (!endingSession) {
    endingSession = import('@/store/authStore')
      .then(({ useAuthStore }) => useAuthStore.getState().logout({ reason: 'expired' }))
      .catch((error) => {
        console.error('Failed to end the expired session:', error);
      })
      .finally(() => {
        endingSession = null;
      });
  }
  return endingSession;
}

// Response interceptor
api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as RetriableConfig | undefined;
    const silent = isSilent(originalRequest);

    if (axios.isCancel(error) || !originalRequest) {
      return Promise.reject(error);
    }

    // Handle 402 Payment Required (web paywall). The server enforces this for
    // free-tier users on web sessions. Refreshing the tier updates the auth
    // store, and ProtectedRoute (which wraps every app route) re-renders the
    // paywall in place — no hard navigation needed, so in-page state on the
    // current screen isn't discarded mid-session.
    if (error.response?.status === 402) {
      const data = error.response.data as { error?: { code?: string } };
      if (data?.error?.code === 'WEB_PAID_ONLY') {
        try {
          const { useAuthStore } = await import('@/store/authStore');
          await useAuthStore.getState().refreshTier();
        } catch {
          /* noop */
        }
        // Don't toast — the paywall screen explains it.
        return Promise.reject(error);
      }
    }

    // Handle 429 Too Many Requests for per-feature usage limits (quiz/flashcard/
    // file_upload/chat). The body carries error.code (one of the LIMIT_CODES in
    // limitCodes.ts) plus { tier, limit, usage, featureType, period }. Track the
    // hit, open the LimitReachedModal, and reject — the generic toast block
    // below is suppressed for this case so we don't double-toast.
    if (error.response?.status === 429) {
      const data = error.response.data as {
        error?: { code?: string; featureType?: string; usage?: number; limit?: number; period?: string };
      };
      const code = data?.error?.code;
      if (isLimitReachedCode(code)) {
        const { featureType, usage, limit, period } = data.error || {};
        trackEvent('limit_hit', {
          limitType: featureType,
          currentUsage: usage,
          limit,
          source: 'server_429',
        });
        try {
          const { useLimitModalStore } = await import('@/store/limitModalStore');
          useLimitModalStore.getState().open({
            limitType: featureType || 'unknown',
            used: usage ?? 0,
            total: limit ?? 0,
            period,
            placement: 'server_429',
          });
        } catch {
          /* noop */
        }
        // Don't toast — the modal explains it.
        return Promise.reject(error);
      }
    }

    // Handle 401. Only a definite "no" from the server ends the session; a
    // refresh that could not be completed (offline, 5xx) changes nothing.
    if (error.response?.status === 401) {
      if (isAuthEndpoint(originalRequest.url)) {
        return Promise.reject(error);
      }

      const currentToken = localStorage.getItem(TOKEN_KEY);
      if (!currentToken) {
        // Nobody is signed in (a public page, or a request that raced a
        // sign-out): there is no session to end and nothing to tell the user.
        return Promise.reject(error);
      }

      if (!originalRequest._retry) {
        originalRequest._retry = true;

        if (bearerOf(originalRequest) !== currentToken) {
          // Sent before sign-in finished, or with a token that has since been
          // replaced: the current one has not been tried yet.
          originalRequest.headers.Authorization = `Bearer ${currentToken}`;
          return api(originalRequest);
        }

        const outcome = await refreshSessionOnce();

        if (outcome.status === 'refreshed') {
          originalRequest.headers.Authorization = `Bearer ${outcome.token}`;
          return api(originalRequest);
        }

        if (outcome.status === 'expired') {
          // Concurrent 401s all arrive here; logout() runs once and says so once.
          await endExpiredSession();
          return Promise.reject(error);
        }

        // The refresh could not be completed. Keep the session and report the
        // real problem — the connection — for something the user asked for.
        if (!silent) {
          toast.error(NETWORK_ERROR_MESSAGE);
        }
        return Promise.reject(error);
      }
      // A second 401 with a freshly accepted token is this endpoint's own
      // answer, not an expired session: fall through to the ordinary handling.
    }

    // Handle 503 Service Unavailable (the server could not reach its
    // database). Bounded retry: up to 2 retries (3 attempts total) with 500ms
    // then 1500ms delays, tracked via _retryCount503 on the request config.
    // Retries go through the same `api` instance so a retried response still
    // passes through these interceptors. A 503 never ends the session.
    // A feature the server has not been set up for (no AI key, no push keys)
    // also answers 503, with a code ending in _NOT_CONFIGURED. Asking again
    // cannot help, and the screen that asked shows the server's own sentence.
    const code503 = (error.response?.data as { error?: { code?: unknown } } | undefined)?.error?.code;
    if (error.response?.status === 503 && typeof code503 === 'string' && code503.endsWith('_NOT_CONFIGURED')) {
      return Promise.reject(error);
    }

    if (error.response?.status === 503) {
      originalRequest._retryCount503 = (originalRequest._retryCount503 ?? 0) + 1;
      if (originalRequest._retryCount503 <= 2) {
        await new Promise((resolve) => setTimeout(resolve, originalRequest._retryCount503 === 1 ? 500 : 1500));
        return api(originalRequest);
      }
      if (!silent) {
        toast.error(SERVICE_UNAVAILABLE_MESSAGE);
      }
      return Promise.reject(error);
    }

    if (silent) {
      return Promise.reject(error);
    }

    // Everything below is a failure of something the user just asked for.
    if (error.response) {
      const { status, data, headers } = error.response;

      // No toast for validation errors (handled by forms) or paywall blocks
      // (handled by the paywall screen).
      if (status === 422 || status === 402) {
        return Promise.reject(error);
      }

      // No toast for a duplicate content report — ReportContentModal renders
      // its own friendly "Already reported" state instead (server returns 400
      // for a repeat report by the same user).
      if (status === 400 && originalRequest.url?.includes('/share/report-content')) {
        return Promise.reject(error);
      }

      toast.error(messageForResponse(status, data, headers as Record<string, unknown> | undefined));
    } else {
      // No response at all: offline, DNS, timeout.
      toast.error(NETWORK_ERROR_MESSAGE);
    }

    return Promise.reject(error);
  }
);

export default api;
