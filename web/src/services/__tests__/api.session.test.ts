import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError } from 'axios';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import toast from 'react-hot-toast';
import api from '../api';
import { authService } from '@/services/auth.service';

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

vi.mock('@/utils/analytics', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('@/services/auth.service', () => ({
  authService: {
    refreshSession: vi.fn(),
  },
}));

const logout = vi.fn(async () => {
  // What the real sign-out does to storage, as far as the interceptor cares.
  localStorage.removeItem('authToken');
  localStorage.removeItem('user_data');
});
const refreshTier = vi.fn();

vi.mock('@/store/authStore', () => ({
  useAuthStore: {
    getState: () => ({ logout, refreshTier }),
  },
}));

const mockedToast = vi.mocked(toast, true);
const refreshSession = vi.mocked(authService.refreshSession);

type Reply = { status: number; data?: unknown; headers?: Record<string, string> } | 'network';

/** Replaces the transport: each request gets the reply `handler` returns for it. */
function serve(handler: (config: InternalAxiosRequestConfig, attempt: number) => Reply) {
  const calls: InternalAxiosRequestConfig[] = [];
  const adapter: AxiosAdapter = async (config) => {
    calls.push(config);
    const reply = handler(config, calls.length);
    if (reply === 'network') {
      throw new AxiosError('Network Error', 'ERR_NETWORK', config, {});
    }
    const response = {
      status: reply.status,
      statusText: String(reply.status),
      data: reply.data,
      headers: reply.headers ?? {},
      config,
    };
    if (reply.status >= 200 && reply.status < 300) return response;
    throw new AxiosError(`Request failed with status code ${reply.status}`, 'ERR_BAD_RESPONSE', config, {}, response);
  };
  api.defaults.adapter = adapter;
  return calls;
}

function signIn(token = 'token-a') {
  localStorage.setItem('authToken', token);
  localStorage.setItem('user_data', JSON.stringify({ id: 'user-a', email: 'a@example.com' }));
}

function sentToken(config: InternalAxiosRequestConfig): string | undefined {
  return config.headers.Authorization as string | undefined;
}

const originalAdapter = api.defaults.adapter;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  api.defaults.adapter = originalAdapter;
});

describe('401 handling', () => {
  it('extends the session once and repeats the request with the new token', async () => {
    signIn('token-a');
    refreshSession.mockImplementation(async () => {
      localStorage.setItem('authToken', 'token-a2');
      return { status: 'refreshed', token: 'token-a2' };
    });
    const calls = serve((_config, attempt) => (attempt === 1 ? { status: 401 } : { status: 200, data: { ok: true } }));

    const response = await api.get('/flashcards/decks');

    expect(response.data).toEqual({ ok: true });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(sentToken(calls[1])).toBe('Bearer token-a2');
    expect(logout).not.toHaveBeenCalled();
    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('keeps the session when the refresh request itself fails (offline or 5xx)', async () => {
    signIn('token-a');
    refreshSession.mockResolvedValue({ status: 'unavailable' });
    serve(() => ({ status: 401 }));

    await expect(api.get('/flashcards/decks')).rejects.toMatchObject({ response: { status: 401 } });

    expect(logout).not.toHaveBeenCalled();
    expect(localStorage.getItem('authToken')).toBe('token-a');
    expect(localStorage.getItem('user_data')).not.toBeNull();
    // A background read says nothing…
    expect(mockedToast.error).not.toHaveBeenCalled();

    // …while something the user asked for explains the real problem: the connection.
    await expect(api.post('/flashcards/decks', { name: 'Biology' })).rejects.toBeTruthy();
    expect(mockedToast.error).toHaveBeenCalledTimes(1);
    expect(mockedToast.error).toHaveBeenCalledWith("Couldn't reach BrainLift. Check your connection and try again.");
    expect(logout).not.toHaveBeenCalled();
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('keeps the session when the refresh throws', async () => {
    signIn('token-a');
    refreshSession.mockRejectedValue(new TypeError('Failed to fetch'));
    serve(() => ({ status: 401 }));

    await expect(api.get('/files')).rejects.toBeTruthy();

    expect(logout).not.toHaveBeenCalled();
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('ends the session exactly once, through logout({ reason: "expired" }), for parallel 401s', async () => {
    signIn('token-a');
    refreshSession.mockResolvedValue({ status: 'expired' });
    serve(() => ({ status: 401 }));

    const results = await Promise.allSettled([
      api.get('/user/subscription'),
      api.get('/xp/profile'),
      api.get('/notifications/history'),
      api.post('/flashcards/decks', { name: 'Chemistry' }),
    ]);

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledWith({ reason: 'expired' });
    // The interceptor itself shows nothing: no toast per failed request.
    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('does nothing for a 401 that arrives after the session has already ended', async () => {
    signIn('token-a');
    refreshSession.mockResolvedValue({ status: 'expired' });
    serve(() => ({ status: 401 }));
    await expect(api.get('/xp/profile')).rejects.toBeTruthy();
    expect(logout).toHaveBeenCalledTimes(1);

    // A straggler from the same page load.
    await expect(api.post('/xp/daily-login')).rejects.toBeTruthy();

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('stays silent for a signed-out visitor: no refresh, no sign-out, no toast', async () => {
    serve(() => ({ status: 401, data: { error: { message: 'Not authenticated' } } }));

    await expect(api.get('/notifications/history')).rejects.toBeTruthy();
    await expect(api.post('/share/abc/import')).rejects.toBeTruthy();

    expect(refreshSession).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('retries with the current token, without a refresh, when the request was sent before sign-in finished', async () => {
    // The request leaves with no token; sign-in completes while it is in flight.
    const calls = serve((config) => {
      if (sentToken(config) === 'Bearer token-b') return { status: 200, data: { tier: 'premium' } };
      signIn('token-b');
      return { status: 401 };
    });
    const pending = api.get('/user/subscription');

    const response = await pending;

    expect(response.data).toEqual({ tier: 'premium' });
    expect(calls).toHaveLength(2);
    expect(refreshSession).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it('never treats a wrong password or a missing session on the auth endpoints as an expired session', async () => {
    signIn('token-a');
    serve(() => ({ status: 401, data: { error: { message: 'Invalid email or password' } } }));

    await expect(api.post('/auth/sign-in/email', {})).rejects.toBeTruthy();
    await expect(api.get('/auth/get-session')).rejects.toBeTruthy();
    await expect(api.post('/auth/session/extend-session')).rejects.toBeTruthy();
    await expect(api.post('/oauth/web/exchange', { code: 'x' })).rejects.toBeTruthy();

    expect(refreshSession).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('does not loop or sign out when an endpoint still answers 401 after a successful refresh', async () => {
    signIn('token-a');
    refreshSession.mockResolvedValue({ status: 'refreshed', token: 'token-a' });
    const calls = serve(() => ({ status: 401, data: { error: { message: 'Not allowed for this account' } } }));

    await expect(api.post('/admin/thing')).rejects.toBeTruthy();

    expect(calls).toHaveLength(2);
    expect(logout).not.toHaveBeenCalled();
    expect(mockedToast.error).toHaveBeenCalledWith('Not allowed for this account');
  });
});

describe('503 and the session', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a 503, then reports trouble — never a sign-out', async () => {
    signIn('token-a');
    const calls = serve(() => ({
      status: 503,
      data: { error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true } },
      headers: { 'retry-after': '5' },
    }));

    const settled = api.post('/flashcards/decks', { name: 'Physics' }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1500);
    const error = (await settled) as { response?: { status?: number } };

    expect(error.response?.status).toBe(503);
    expect(calls).toHaveLength(3);
    expect(mockedToast.error).toHaveBeenCalledTimes(1);
    expect(mockedToast.error).toHaveBeenCalledWith('BrainLift is having trouble right now. Please try again in a moment.');
    expect(refreshSession).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('says nothing when a background read keeps getting 503', async () => {
    signIn('token-a');
    serve(() => ({ status: 503, data: { error: { code: 'SERVICE_UNAVAILABLE' } } }));

    const settled = api.get('/user/subscription').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1500);
    await settled;

    expect(mockedToast.error).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });
});

describe('error toasts', () => {
  it('shows nothing for background reads, whatever went wrong', async () => {
    signIn();
    serve((config) => {
      if (config.url === '/notifications/history') return { status: 500 };
      if (config.url === '/user/blocklist') return { status: 500, data: { error: { message: 'Failed to fetch blocklist' } } };
      if (config.url === '/xp/profile') return { status: 404 };
      return 'network';
    });

    await Promise.allSettled([
      api.get('/notifications/history'),
      api.get('/user/blocklist'),
      api.get('/xp/profile'),
      api.get('/user/subscription'),
      api.head('/files/1'),
    ]);

    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('shows nothing for any request marked silent', async () => {
    signIn();
    serve((config) => (config.url === '/xp/daily-login' ? 'network' : { status: 500 }));

    await Promise.allSettled([
      api.post('/xp/daily-login', undefined, { silent: true }),
      api.put('/user/profile', { studentType: 'college' }, { silent: true }),
      api.delete('/files/1', { silent: true }),
    ]);

    expect(mockedToast.error).not.toHaveBeenCalled();
  });

  it('explains a lost connection for something the user asked for', async () => {
    signIn();
    serve(() => 'network');

    await expect(api.post('/user/reset-stats')).rejects.toBeTruthy();

    expect(mockedToast.error).toHaveBeenCalledTimes(1);
    expect(mockedToast.error).toHaveBeenCalledWith("Couldn't reach BrainLift. Check your connection and try again.");
  });

  it("shows the server's own message when there is one", async () => {
    signIn();
    serve(() => ({ status: 400, data: { error: { message: 'A deck needs at least one card.' } } }));

    await expect(api.post('/flashcards/decks', {})).rejects.toBeTruthy();

    expect(mockedToast.error).toHaveBeenCalledWith('A deck needs at least one card.');
  });

  it('shows a specific sentence, never a generic one, when the server sent no message', async () => {
    signIn();
    serve((config) => ({ status: config.url === '/a' ? 500 : config.url === '/b' ? 404 : 400 }));

    await Promise.allSettled([api.post('/a'), api.post('/b'), api.post('/c')]);

    const shown = mockedToast.error.mock.calls.map((call) => String(call[0]));
    expect(shown).toHaveLength(3);
    shown.forEach((sentence) => {
      expect(sentence).not.toMatch(/an error occurred/i);
      expect(sentence.length).toBeGreaterThan(15);
    });
    expect(new Set(shown).size).toBe(3);
  });

  it('lets a read opt in to the toast with silent: false', async () => {
    signIn();
    serve(() => ({ status: 500, data: { error: { message: 'Export failed' } } }));

    await expect(api.get('/pdf/export/1', { silent: false })).rejects.toBeTruthy();

    expect(mockedToast.error).toHaveBeenCalledWith('Export failed');
  });

  it('turns a rate limit into "Try again in N minutes" using Retry-After', async () => {
    signIn();
    serve(() => ({ status: 429, data: { error: { message: 'Too many requests' } }, headers: { 'retry-after': '120' } }));

    await expect(api.post('/support/tickets', {})).rejects.toBeTruthy();

    expect(mockedToast.error).toHaveBeenCalledWith('Too many attempts. Try again in 2 minutes.');
  });

  it('leaves validation errors to the form', async () => {
    signIn();
    serve(() => ({ status: 422, data: { error: { message: 'Name is required' } } }));

    await expect(api.post('/flashcards/decks', {})).rejects.toBeTruthy();

    expect(mockedToast.error).not.toHaveBeenCalled();
  });
});
