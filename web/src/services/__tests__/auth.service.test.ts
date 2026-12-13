import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthRequestError, authService, needsStudyLevel, normalizeUser } from '../auth.service';
import { API_BASE_URL } from '@/config/constants';

type FetchArgs = [input: string, init?: RequestInit];

const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function offline(): Promise<Response> {
  return Promise.reject(new TypeError('Failed to fetch'));
}

function sentBody(call = 0): Record<string, unknown> {
  return JSON.parse(String(fetchMock.mock.calls[call][1]?.body));
}

const storedUser = { id: 'user-a', email: 'a@example.com', username: 'A', studentType: 'college', student_type: 'college', createdAt: '2026-01-01T00:00:00.000Z' };

function signIn(token = 'token-a') {
  localStorage.setItem('authToken', token);
  localStorage.setItem('user_data', JSON.stringify(storedUser));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  // Each test starts with no cached provider list.
  (authService as unknown as { providersPromise: unknown }).providersPromise = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('validateSession — only a definite answer ends a session', () => {
  it('reports "unknown" and touches nothing when the network is down', async () => {
    signIn();
    fetchMock.mockImplementation(offline);

    expect(await authService.validateSession()).toEqual({ status: 'unknown' });
    expect(localStorage.getItem('authToken')).toBe('token-a');
    expect(localStorage.getItem('user_data')).not.toBeNull();
  });

  it.each([500, 502, 503, 504, 429, 403])('reports "unknown" for HTTP %i', async (status) => {
    signIn();
    fetchMock.mockResolvedValue(json({ error: { message: 'x', code: 'SERVICE_UNAVAILABLE', retryable: true } }, status));

    expect(await authService.validateSession()).toEqual({ status: 'unknown' });
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('reports "unknown" when the request times out', async () => {
    signIn();
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    expect(await authService.validateSession({ timeoutMs: 20 })).toEqual({ status: 'unknown' });
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('reports "unknown" for a 200 that is not from the API (captive portal page)', async () => {
    signIn();
    fetchMock.mockResolvedValue(new Response('<html>Sign in to Wi-Fi</html>', { status: 200 }));

    expect(await authService.validateSession()).toEqual({ status: 'unknown' });
  });

  it('reports "invalid" for a 401', async () => {
    signIn();
    fetchMock.mockResolvedValue(json({ error: { message: 'Invalid session' } }, 401));

    expect(await authService.validateSession()).toEqual({ status: 'invalid' });
    // Reporting is all it does: ending the session is the store's single logout path.
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });

  it('reports "invalid" for the server\'s "no such session" answer (200 null)', async () => {
    signIn();
    fetchMock.mockResolvedValue(json(null));

    expect(await authService.validateSession()).toEqual({ status: 'invalid' });
  });

  it('returns fresh user data for a valid session, sending the stored token', async () => {
    signIn();
    fetchMock.mockResolvedValue(
      json({
        token: 'token-a',
        user: { id: 'user-a', email: 'a@example.com', name: 'Ada', student_type: 'adult', avatar_url: 'https://example.com/a.png' },
        session: { id: 's1', token: 'token-a', userId: 'user-a', expiresAt: '2026-02-01T00:00:00.000Z' },
      }),
    );

    const check = await authService.validateSession();

    expect(check.status).toBe('valid');
    if (check.status !== 'valid') return;
    expect(check.token).toBe('token-a');
    expect(check.user).toMatchObject({ id: 'user-a', name: 'Ada', studentType: 'adult', student_type: 'adult', avatarUrl: 'https://example.com/a.png' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API_BASE_URL}/auth/get-session`);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-a');
  });

  it('getSession keeps returning the stored session while the server cannot be reached', async () => {
    signIn();
    fetchMock.mockImplementation(offline);

    const session = await authService.getSession();

    expect(session?.user.id).toBe('user-a');
    expect(session?.token).toBe('token-a');
    expect(localStorage.getItem('authToken')).toBe('token-a');
  });
});

describe('refreshSession', () => {
  it('reports "expired" only for a definite 401', async () => {
    signIn();
    fetchMock.mockResolvedValue(json({ error: { message: 'Session expired' } }, 401));

    expect(await authService.refreshSession()).toEqual({ status: 'expired' });
  });

  it.each([
    ['the network is down', () => offline()],
    ['the server answers 500', () => Promise.resolve(json({ error: { message: 'Failed to extend session' } }, 500))],
    ['the database is unavailable (503)', () => Promise.resolve(json({ error: { code: 'SERVICE_UNAVAILABLE', retryable: true } }, 503))],
    ['the answer has no token', () => Promise.resolve(json({}))],
  ])('reports "unavailable" and keeps the token when %s', async (_label, reply) => {
    signIn();
    fetchMock.mockImplementation(reply);

    expect(await authService.refreshSession()).toEqual({ status: 'unavailable' });
    expect(localStorage.getItem('authToken')).toBe('token-a');
    expect(localStorage.getItem('user_data')).not.toBeNull();
  });

  it('stores the new token and refreshed user on success', async () => {
    signIn();
    fetchMock.mockResolvedValue(
      json({ token: 'token-a2', user: { id: 'user-a', email: 'a@example.com', name: 'Ada L', student_type: 'college' } }),
    );

    expect(await authService.refreshSession()).toEqual({ status: 'refreshed', token: 'token-a2' });
    expect(localStorage.getItem('authToken')).toBe('token-a2');
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}')).toMatchObject({ id: 'user-a', name: 'Ada L' });
  });

  it('does not write a token for a student who signed out while the refresh was in flight', async () => {
    signIn();
    fetchMock.mockImplementation(async () => {
      localStorage.removeItem('authToken');
      localStorage.removeItem('user_data');
      return json({ token: 'token-a2' });
    });

    expect(await authService.refreshSession()).toEqual({ status: 'unavailable' });
    expect(localStorage.getItem('authToken')).toBeNull();
  });
});

describe('sign-in', () => {
  it('returns the user in the stored shape without writing storage itself', async () => {
    fetchMock.mockResolvedValue(
      json({ token: 'token-a', user: { id: 'user-a', email: 'a@example.com', name: 'Ada', student_type: 'high_school' } }),
    );

    const result = await authService.login({ email: 'a@example.com', password: 'Passw0rd!' });

    expect(result.token).toBe('token-a');
    expect(result.user).toMatchObject({ id: 'user-a', studentType: 'high_school', student_type: 'high_school', username: 'Ada' });
    expect(localStorage.getItem('authToken')).toBeNull();
    expect(sentBody()).toEqual({ email: 'a@example.com', password: 'Passw0rd!' });
  });

  it('says how long to wait when rate limited, from Retry-After', async () => {
    fetchMock.mockResolvedValue(json({ error: { message: 'Too many requests' } }, 429, { 'Retry-After': '840' }));

    await expect(authService.login({ email: 'a@example.com', password: 'x' })).rejects.toThrow(
      'Too many attempts. Try again in 14 minutes.',
    );
  });

  it('says "1 minute" for a short wait and copes with a missing header', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Too many requests' } }, 429, { 'Retry-After': '20' }));
    await expect(authService.login({ email: 'a@example.com', password: 'x' })).rejects.toThrow(
      'Too many attempts. Try again in 1 minute.',
    );

    fetchMock.mockResolvedValueOnce(json({}, 429));
    await expect(authService.login({ email: 'a@example.com', password: 'x' })).rejects.toThrow(
      'Too many attempts. Try again in a few minutes.',
    );
  });

  it('explains a lost connection instead of a generic failure', async () => {
    fetchMock.mockImplementation(offline);

    const error = await authService.login({ email: 'a@example.com', password: 'x' }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AuthRequestError);
    expect((error as AuthRequestError).message).toBe("Couldn't reach BrainLift. Check your connection and try again.");
    expect((error as AuthRequestError).isNetworkError).toBe(true);
  });

  it("passes on the server's message for a wrong password", async () => {
    fetchMock.mockResolvedValue(json({ error: { message: 'Invalid email or password' } }, 400));

    await expect(authService.login({ email: 'a@example.com', password: 'x' })).rejects.toThrow('Invalid email or password');
  });

  it('reports database trouble (503) as temporary', async () => {
    fetchMock.mockResolvedValue(json({ error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE' } }, 503));

    await expect(authService.login({ email: 'a@example.com', password: 'x' })).rejects.toThrow(
      'BrainLift is having trouble right now. Please try again in a moment.',
    );
  });
});

describe('sign-up', () => {
  const form = { name: 'Bea', email: 'b@example.com', password: 'Passw0rd!', confirmPassword: 'Passw0rd!', studentType: 'middle_school' };

  it('sends exactly email, password, name and study level — never a role', async () => {
    fetchMock.mockResolvedValue(json({ token: 'token-b', user: { id: 'user-b', email: 'b@example.com', name: 'Bea' } }));

    await authService.register({ ...form, role: 'admin' } as typeof form);

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API_BASE_URL}/auth/sign-up/email`);
    expect(sentBody()).toEqual({ email: 'b@example.com', password: 'Passw0rd!', name: 'Bea', studentType: 'middle_school' });
    expect(sentBody()).not.toHaveProperty('role');
    expect(sentBody()).not.toHaveProperty('confirmPassword');
  });

  it('returns a signed-in user whose study level is in the shape the Profile page reads', async () => {
    // The sign-up response does not echo the study level back.
    fetchMock.mockResolvedValue(json({ token: 'token-b', user: { id: 'user-b', email: 'b@example.com', name: 'Bea', createdAt: '2026-03-01T10:00:00.000Z' } }));

    const result = await authService.register(form);

    expect(result.token).toBe('token-b');
    expect(result.user.student_type).toBe('middle_school');
    expect(result.user.studentType).toBe('middle_school');
    expect(result.user.createdAt).toBe('2026-03-01T10:00:00.000Z');
    expect(needsStudyLevel(result.user)).toBe(false);
  });

  it('accepts the token nested in a session object', async () => {
    fetchMock.mockResolvedValue(json({ user: { id: 'user-b', email: 'b@example.com' }, session: { token: 'token-nested' } }));

    expect((await authService.register(form)).token).toBe('token-nested');
  });

  it('shows the rate-limit wait on sign-up too', async () => {
    fetchMock.mockResolvedValue(json({ error: { message: 'Too many requests' } }, 429, { 'Retry-After': '120' }));

    await expect(authService.register(form)).rejects.toThrow('Too many attempts. Try again in 2 minutes.');
  });
});

describe('OAuth providers', () => {
  it('asks once per session and caches the answer', async () => {
    fetchMock.mockResolvedValue(json({ google: true, apple: false, standIn: false }));

    expect(await authService.getProviders()).toEqual({ google: true, apple: false, standIn: false });
    expect(await authService.getProviders()).toEqual({ google: true, apple: false, standIn: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${API_BASE_URL}/auth/providers`);
  });

  it('means "no buttons" when the lookup fails, and tries again next time', async () => {
    fetchMock.mockImplementationOnce(offline);
    expect(await authService.getProviders()).toEqual({ google: false, apple: false, standIn: false });

    fetchMock.mockResolvedValueOnce(json({ google: true, apple: true, standIn: true }));
    expect(await authService.getProviders()).toEqual({ google: true, apple: true, standIn: true });
  });

  it('treats anything but literal true as off', async () => {
    fetchMock.mockResolvedValue(json({ google: 'yes', apple: 1 }));

    expect(await authService.getProviders()).toEqual({ google: false, apple: false, standIn: false });
  });

  it('builds the start address from the API base with the intended page encoded', () => {
    expect(authService.oauthStartUrl('google', '/flashcards/d1/study?card=2')).toBe(
      `${API_BASE_URL}/oauth/web/google/start?next=%2Fflashcards%2Fd1%2Fstudy%3Fcard%3D2`,
    );
    expect(authService.oauthStartUrl('apple', '/dashboard')).toBe(`${API_BASE_URL}/oauth/web/apple/start?next=%2Fdashboard`);
  });
});

describe('OAuth code exchange', () => {
  it('posts the code and returns the session with the notice', async () => {
    fetchMock.mockResolvedValue(
      json({ token: 'token-o', user: { id: 'user-o', email: 'o@example.com', name: 'Oz', student_type: null }, isNewUser: true, notice: 'password_reset_required' }),
    );

    const result = await authService.exchangeOAuthCode('one-time');

    expect(fetchMock.mock.calls[0][0]).toBe(`${API_BASE_URL}/oauth/web/exchange`);
    expect(sentBody()).toEqual({ code: 'one-time' });
    expect(result).toMatchObject({ token: 'token-o', isNewUser: true, notice: 'password_reset_required' });
    expect(result.user.studentType).toBe('');
    expect(needsStudyLevel(result.user)).toBe(true);
  });

  it('ignores a notice it does not know', async () => {
    fetchMock.mockResolvedValue(json({ token: 't', user: { id: 'u', email: 'u@example.com', student_type: 'adult' }, notice: 'something_else' }));

    expect((await authService.exchangeOAuthCode('c')).notice).toBeUndefined();
  });

  it.each([400, 401, 404, 410])('explains an expired or used code (HTTP %i)', async (status) => {
    fetchMock.mockResolvedValue(json({ error: { message: 'invalid_grant' } }, status));

    await expect(authService.exchangeOAuthCode('stale')).rejects.toThrow(
      'This sign-in link has expired or was already used. Please sign in again.',
    );
  });

  it('explains a lost connection', async () => {
    fetchMock.mockImplementation(offline);

    await expect(authService.exchangeOAuthCode('c')).rejects.toThrow("Couldn't reach BrainLift. Check your connection and try again.");
  });
});

describe('server-side sign-out', () => {
  it('tells the server, with the bearer token', async () => {
    signIn('token-a');
    fetchMock.mockResolvedValue(json({ success: true }));

    expect(await authService.signOutRemote('token-a')).toBe('done');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API_BASE_URL}/auth/sign-out`);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-a');
    expect(localStorage.getItem('brainlift:pending-signout')).toBeNull();
  });

  it('queues the sign-out while offline without even trying the network', async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });

    expect(await authService.signOutRemote('token-a')).toBe('queued');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('brainlift:pending-signout') ?? '[]')).toEqual(['token-a']);
  });

  it('queues the sign-out when the request fails, and delivers it when the connection returns', async () => {
    fetchMock.mockImplementationOnce(offline);
    expect(await authService.signOutRemote('token-a')).toBe('queued');

    // Still unreachable: stays queued.
    fetchMock.mockImplementationOnce(offline);
    await authService.flushPendingSignOuts();
    expect(JSON.parse(localStorage.getItem('brainlift:pending-signout') ?? '[]')).toEqual(['token-a']);

    // The next student has signed in meanwhile; their cookie must not be touched.
    signIn('token-b');
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await authService.flushPendingSignOuts();

    const [, init] = fetchMock.mock.calls[2];
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token-a');
    expect(init?.credentials).toBe('omit');
    expect(localStorage.getItem('brainlift:pending-signout')).toBeNull();
    expect(localStorage.getItem('authToken')).toBe('token-b');
  });

  it('treats "already signed out" (401) as delivered', async () => {
    localStorage.setItem('brainlift:pending-signout', JSON.stringify(['token-old']));
    fetchMock.mockResolvedValue(json({ error: { message: 'Not authenticated' } }, 401));

    await authService.flushPendingSignOuts();

    expect(localStorage.getItem('brainlift:pending-signout')).toBeNull();
  });
});

describe('user shape', () => {
  it('writes the study level under both spellings whichever one the server used', () => {
    expect(normalizeUser({ id: 'u', email: 'u@example.com', studentType: 'college' })).toMatchObject({ studentType: 'college', student_type: 'college' });
    expect(normalizeUser({ id: 'u', email: 'u@example.com', student_type: 'adult' })).toMatchObject({ studentType: 'adult', student_type: 'adult' });
  });

  it('marks an account with no study level so it can be asked once', () => {
    expect(needsStudyLevel(normalizeUser({ id: 'u', email: 'u@example.com', student_type: null }))).toBe(true);
    expect(needsStudyLevel(normalizeUser({ id: 'u', email: 'u@example.com' }))).toBe(true);
    expect(needsStudyLevel(normalizeUser({ id: 'u', email: 'u@example.com', studentType: 'elementary' }))).toBe(false);
  });

  it('does not treat a record stored by an older build (no field at all) as missing a level', () => {
    const legacy = { id: 'u', email: 'u@example.com', username: 'u', createdAt: '2025-01-01T00:00:00.000Z' };
    expect(needsStudyLevel(legacy)).toBe(false);
    expect(needsStudyLevel(null)).toBe(false);
  });

  it('never keeps a role on the stored user', () => {
    expect(normalizeUser({ id: 'u', email: 'u@example.com', role: 'admin' })).not.toHaveProperty('role');
  });
});
