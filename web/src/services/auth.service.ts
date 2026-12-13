import {
  API_BASE_URL,
  PENDING_SIGN_OUT_KEY,
  SIGNED_OUT_KEY,
  TOKEN_KEY,
  USER_KEY,
} from '@/config/constants';
import { NETWORK_ERROR_MESSAGE, messageForResponse } from '@/lib/apiErrors';

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface RegisterData {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  username?: string;
  studentType: string;
}

export interface User {
  id: string;
  email: string;
  username: string;
  name?: string;
  /** Study level. Empty string when the account has none yet (new Google/Apple sign-ins). */
  studentType?: string;
  /** Same value as `studentType`; the Profile page reads this spelling. */
  student_type?: string;
  avatarUrl?: string;
  avatar_url?: string;
  chat_background?: string;
  chat_background_url?: string;
  createdAt: string;
  emailVerified?: boolean;
}

export interface AuthResponse {
  user: User;
  token: string;
  session: {
    id: string;
    userId: string;
    expiresAt: string;
  };
}

export type OAuthProvider = 'google' | 'apple';

export interface OAuthProviders {
  google: boolean;
  apple: boolean;
  /** True when the buttons lead to the local stand-in instead of the real providers. */
  standIn: boolean;
}

export type OAuthNotice = 'password_reset_required';

export interface OAuthExchangeResult {
  user: User;
  token: string;
  isNewUser: boolean;
  notice?: OAuthNotice;
}

/**
 * Outcome of asking the server whether the session is still good.
 *   valid   – the server confirmed it (fresh user data attached)
 *   invalid – the server definitely rejected it (401, or its "no session" answer)
 *   unknown – no answer (offline, timeout, 5xx/503): the session must be kept
 */
export type SessionCheck =
  | { status: 'valid'; user: User; token: string; expiresAt?: string }
  | { status: 'invalid' }
  | { status: 'unknown' };

/**
 * Outcome of extending the session after a 401.
 *   refreshed   – carry on with `token`
 *   expired     – the server definitely refused (401): the session is over
 *   unavailable – the refresh itself could not be completed: keep the session
 */
export type RefreshResult =
  | { status: 'refreshed'; token: string }
  | { status: 'expired' }
  | { status: 'unavailable' };

/** A failed auth request, carrying a sentence that is safe to show as-is. */
export class AuthRequestError extends Error {
  readonly status: number | null;
  readonly userMessage: string;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'AuthRequestError';
    this.status = status;
    this.userMessage = message;
  }

  /** True when the server was never reached. */
  get isNetworkError(): boolean {
    return this.status === null;
  }
}

type RawUser = Record<string, unknown>;

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function toIsoString(value: unknown, fallback?: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) return value;
  return fallback ?? new Date().toISOString();
}

/**
 * One stored shape for every sign-in method. The server names fields in two
 * styles (`studentType` from sign-up, `student_type` from session lookups);
 * both spellings are written so every screen finds the one it reads.
 * `fallback` supplies values the server left out (e.g. the study level the
 * visitor just chose on the sign-up form).
 */
export function normalizeUser(raw: RawUser, fallback: Partial<User> = {}): User {
  const email = firstString(raw.email, fallback.email) ?? '';
  const name = firstString(raw.name, raw.full_name, fallback.name) ?? '';
  const studentType =
    firstString(raw.studentType, raw.student_type, fallback.studentType, fallback.student_type) ?? '';
  const avatar = firstString(raw.avatarUrl, raw.avatar_url, raw.image, fallback.avatarUrl, fallback.avatar_url);
  const chatBackground = firstString(
    raw.chat_background_url,
    raw.chatBackgroundUrl,
    raw.chat_background,
    fallback.chat_background_url,
    fallback.chat_background,
  );
  return {
    id: String(raw.id ?? fallback.id ?? ''),
    email,
    name,
    username: firstString(raw.username, name, fallback.username) ?? email.split('@')[0] ?? '',
    studentType,
    student_type: studentType,
    avatarUrl: avatar,
    avatar_url: avatar,
    chat_background: chatBackground,
    chat_background_url: chatBackground,
    createdAt: toIsoString(raw.createdAt, fallback.createdAt),
    emailVerified: Boolean(raw.emailVerified ?? fallback.emailVerified ?? false),
  };
}

/**
 * True when the account is known to have no study level. A record stored by
 * an older build may lack the field altogether; that is "unknown", not
 * "missing", and must not send an existing student to the profile step.
 */
export function needsStudyLevel(user: User | null | undefined): boolean {
  if (!user) return false;
  const value = user.studentType ?? user.student_type;
  return value === '' || value === null;
}

const NO_PROVIDERS: OAuthProviders = { google: false, apple: false, standIn: false };

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  body?: unknown;
  /** Bearer token to send. `undefined` sends the stored one; `null` sends none. */
  token?: string | null;
  timeoutMs?: number;
  credentials?: RequestCredentials;
}

interface RawResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  /** Parsed JSON body, or `undefined` when the body was not JSON. */
  data: unknown;
}

class AuthService {
  private providersPromise: Promise<OAuthProviders> | null = null;

  /** Sends a request and reports the outcome without judging it. Throws only when the server was not reached. */
  private async send(path: string, options: RequestOptions = {}): Promise<RawResponse> {
    const { method = 'GET', body, timeoutMs = 15000, credentials = 'include' } = options;
    const token = options.token === undefined ? this.getToken() : options.token;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method,
        credentials,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw new AuthRequestError(NETWORK_ERROR_MESSAGE, null);
    } finally {
      clearTimeout(timer);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      data = undefined;
    }
    return { ok: response.ok, status: response.status, headers: response.headers, data };
  }

  /** Like `send`, but a non-2xx answer throws with a sentence fit for the screen. */
  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(path, options);
    if (!response.ok) {
      throw new AuthRequestError(messageForResponse(response.status, response.data, response.headers), response.status);
    }
    return response.data as T;
  }

  private toAuthResponse(user: User, token: string, expiresAt?: unknown): AuthResponse {
    return {
      user,
      token,
      session: {
        // The token doubles as the session id on the client.
        id: token,
        userId: user.id,
        expiresAt: toIsoString(expiresAt, new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()),
      },
    };
  }

  /** Password sign-in. Does not touch storage: the auth store persists the session. */
  async login(credentials: LoginCredentials): Promise<AuthResponse> {
    const data = await this.request<{ user?: RawUser; token?: string }>('/auth/sign-in/email', {
      method: 'POST',
      token: null,
      body: { email: credentials.email, password: credentials.password },
    });
    if (!data?.user || !data.token) {
      throw new AuthRequestError('Sign-in did not complete. Please try again.', 200);
    }
    return this.toAuthResponse(normalizeUser(data.user), data.token);
  }

  /**
   * Sign-up. Email confirmation is off, so the response already carries a
   * session. Only these four fields are sent — never a role.
   */
  async register(input: RegisterData): Promise<AuthResponse> {
    const name = input.name || input.username || input.email.split('@')[0];
    const data = await this.request<{ user?: RawUser; token?: string; session?: { token?: string; expiresAt?: string } }>(
      '/auth/sign-up/email',
      {
        method: 'POST',
        token: null,
        body: { email: input.email, password: input.password, name, studentType: input.studentType },
      },
    );
    const token = data?.token || data?.session?.token;
    if (!data?.user || !token) {
      throw new AuthRequestError('Your account was not created. Please try again.', 200);
    }
    const user = normalizeUser(data.user, { name, email: input.email, studentType: input.studentType });
    return this.toAuthResponse(user, token, data.session?.expiresAt);
  }

  /** Which "Continue with …" buttons to show. Never throws; a failure means no buttons. */
  getProviders(): Promise<OAuthProviders> {
    if (!this.providersPromise) {
      const attempt = this.request<Partial<OAuthProviders>>('/auth/providers', { token: null, timeoutMs: 6000 }).then(
        (data) => ({
          google: data?.google === true,
          apple: data?.apple === true,
          standIn: data?.standIn === true,
        }),
      );
      this.providersPromise = attempt.catch(() => {
        // Only a real answer is cached for the session; a failure is retried next time.
        this.providersPromise = null;
        return NO_PROVIDERS;
      });
    }
    return this.providersPromise;
  }

  /** The address that starts the server-side Google/Apple flow. */
  oauthStartUrl(provider: OAuthProvider, next: string): string {
    return `${API_BASE_URL}/oauth/web/${provider}/start?next=${encodeURIComponent(next)}`;
  }

  /** Trades the one-time code from `/auth/callback` for a session. */
  async exchangeOAuthCode(code: string): Promise<OAuthExchangeResult> {
    const response = await this.send('/oauth/web/exchange', { method: 'POST', token: null, body: { code } });
    if (!response.ok) {
      const message =
        response.status >= 400 && response.status < 500 && response.status !== 429
          ? 'This sign-in link has expired or was already used. Please sign in again.'
          : messageForResponse(response.status, response.data, response.headers);
      throw new AuthRequestError(message, response.status);
    }
    const data = response.data as { user?: RawUser; token?: string; isNewUser?: boolean; notice?: string } | undefined;
    if (!data?.user || !data.token) {
      throw new AuthRequestError("We couldn't complete the sign-in. Please try again.", response.status);
    }
    return {
      user: normalizeUser(data.user),
      token: data.token,
      isNewUser: data.isNewUser === true,
      notice: data.notice === 'password_reset_required' ? 'password_reset_required' : undefined,
    };
  }

  /**
   * Ends the session on the server. Never throws. When the server cannot be
   * reached the token is kept in a retry list, so signing out offline still
   * invalidates the session once the connection returns.
   */
  async signOutRemote(token: string): Promise<'done' | 'queued'> {
    const delivered = typeof navigator !== 'undefined' && navigator.onLine === false ? false : await this.deliverSignOut(token);
    if (delivered) return 'done';
    const pending = this.readPendingSignOuts();
    if (!pending.includes(token)) this.writePendingSignOuts([...pending, token]);
    return 'queued';
  }

  /** Retries server-side sign-outs that could not be delivered earlier. */
  async flushPendingSignOuts(): Promise<void> {
    for (const token of this.readPendingSignOuts()) {
      // A token that became the current session again must not be revoked.
      const stillWanted = token !== this.getToken();
      if (stillWanted && !(await this.deliverSignOut(token))) return;
      this.writePendingSignOuts(this.readPendingSignOuts().filter((entry) => entry !== token));
    }
  }

  private async deliverSignOut(token: string): Promise<boolean> {
    try {
      // Without cookies: the reply clears the session cookie, and by the time a
      // queued sign-out is delivered that cookie may belong to the next student.
      const response = await this.send('/auth/sign-out', {
        method: 'POST',
        token,
        timeoutMs: 5000,
        credentials: token === this.getToken() ? 'include' : 'omit',
      });
      // 401 means the session is already gone, which is the goal.
      return response.ok || response.status === 401;
    } catch {
      return false;
    }
  }

  private readPendingSignOuts(): string[] {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(PENDING_SIGN_OUT_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  }

  private writePendingSignOuts(tokens: string[]): void {
    try {
      if (tokens.length === 0) localStorage.removeItem(PENDING_SIGN_OUT_KEY);
      else localStorage.setItem(PENDING_SIGN_OUT_KEY, JSON.stringify(tokens));
    } catch {
      /* noop */
    }
  }

  async forgotPassword(email: string): Promise<void> {
    await this.request('/auth/forget-password', {
      method: 'POST',
      token: null,
      body: { email, redirectTo: `${window.location.origin}/auth/reset-password` },
    });
  }

  async resetPassword(token: string, password: string): Promise<void> {
    await this.request('/auth/reset-password', {
      method: 'POST',
      token: null,
      body: { newPassword: password, token },
    });
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.request('/auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    });
  }

  async uploadAvatar(base64Image: string): Promise<void> {
    await this.request('/user/avatar', { method: 'POST', body: { avatarUrl: base64Image }, timeoutMs: 60000 });
  }

  async uploadChatBackground(base64Image: string): Promise<void> {
    await this.request('/user/chat-background', { method: 'POST', body: { background: base64Image }, timeoutMs: 60000 });
  }

  async removeChatBackground(): Promise<void> {
    await this.request('/user/chat-background', { method: 'POST', body: { background: null } });
  }

  /**
   * Asks the server about the current session (the stored token, or the
   * session cookie when there is none). Reads only: it never clears or writes
   * storage — the auth store decides what an answer means.
   */
  async validateSession(options: { timeoutMs?: number } = {}): Promise<SessionCheck> {
    const sentToken = this.getToken();
    let response: RawResponse;
    try {
      response = await this.send('/auth/get-session', { token: sentToken, timeoutMs: options.timeoutMs ?? 10000 });
    } catch {
      return { status: 'unknown' };
    }
    if (response.status === 401) return { status: 'invalid' };
    if (!response.ok) return { status: 'unknown' };
    // The endpoint answers 200 with JSON `null` when there is no such session.
    // A body that is not JSON at all (a captive portal page) proves nothing.
    if (response.data === undefined) return { status: 'unknown' };
    if (response.data === null) return { status: 'invalid' };
    if (typeof response.data !== 'object') return { status: 'unknown' };
    const data = response.data as { user?: RawUser | null; token?: string; session?: { token?: string; expiresAt?: string } | null };
    if (!data.user) {
      // An explicit empty session is an answer; an unrelated object is not.
      return 'user' in data || 'session' in data ? { status: 'invalid' } : { status: 'unknown' };
    }
    const token = firstString(data.token, data.session?.token, sentToken);
    if (!token) return { status: 'invalid' };
    const stored = this.getCurrentUser();
    const sameUser = stored && stored.id === String(data.user.id);
    return {
      status: 'valid',
      user: normalizeUser(data.user, sameUser ? stored : {}),
      token,
      expiresAt: data.session?.expiresAt,
    };
  }

  /**
   * The current session, or null when the server says there is none. When the
   * server cannot be reached the stored session is returned unchanged.
   */
  async getSession(): Promise<AuthResponse | null> {
    const check = await this.validateSession();
    if (check.status === 'valid') return this.toAuthResponse(check.user, check.token, check.expiresAt);
    if (check.status === 'invalid') return null;
    const user = this.getCurrentUser();
    const token = this.getToken();
    return user && token ? this.toAuthResponse(user, token) : null;
  }

  /** Extends the session after a 401. Stores the new token when there is one. */
  async refreshSession(): Promise<RefreshResult> {
    const token = this.getToken();
    if (!token) return { status: 'expired' };

    let response: RawResponse;
    try {
      response = await this.send('/auth/session/extend-session', { method: 'POST', token });
    } catch {
      return { status: 'unavailable' };
    }
    if (response.status === 401) return { status: 'expired' };
    if (!response.ok) return { status: 'unavailable' };

    const data = response.data as { token?: string; session?: { token?: string }; user?: RawUser } | undefined;
    const newToken = firstString(data?.token, data?.session?.token);
    if (!newToken) return { status: 'unavailable' };
    // The student may have signed out (or another signed in) while this was in flight.
    if (this.getToken() !== token) return { status: 'unavailable' };

    localStorage.setItem(TOKEN_KEY, newToken);
    const stored = this.getCurrentUser();
    if (data?.user && stored && stored.id === String(data.user.id)) {
      this.storeUser(normalizeUser(data.user, stored));
    }
    return { status: 'refreshed', token: newToken };
  }

  getCurrentUser(): User | null {
    try {
      const raw = localStorage.getItem(USER_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as User | null;
      return parsed && typeof parsed === 'object' && typeof parsed.id === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  getToken(): string | null {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  }

  /** Makes `user` the signed-in user of this browser. Every sign-in method ends here. */
  storeSession(user: User, token: string): void {
    localStorage.setItem(TOKEN_KEY, token);
    this.storeUser(user);
    localStorage.removeItem(SIGNED_OUT_KEY);
  }

  storeUser(user: User): void {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  }

  /** Removes the token and user record. Use `authStore.logout()` to sign someone out. */
  clearToken(): void {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    } catch {
      /* noop */
    }
  }

  markSignedOut(): void {
    try {
      localStorage.setItem(SIGNED_OUT_KEY, '1');
    } catch {
      /* noop */
    }
  }

  /** True when the last thing that happened on this browser was a sign-out. */
  wasSignedOut(): boolean {
    try {
      return localStorage.getItem(SIGNED_OUT_KEY) === '1';
    } catch {
      return false;
    }
  }

  async isAuthenticated(): Promise<boolean> {
    const session = await this.getSession();
    return !!session && !!session.user;
  }
}

export const authService = new AuthService();
