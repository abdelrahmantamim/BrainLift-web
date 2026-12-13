import { AxiosError } from 'axios';
import type { AxiosAdapter } from 'axios';
import { vi } from 'vitest';

/**
 * A tiny stand-in for the auth side of the API, for unit tests. It answers
 * both transports the web app uses: `fetch` (auth service) and the axios
 * instance (everything else). Flip `online` to simulate losing the network;
 * set `status` to make every request answer with that HTTP status instead.
 */
export interface TestAccount {
  id: string;
  email: string;
  password: string;
  name: string;
  studentType: string | null;
  tier: 'free' | 'premium' | 'ultra';
}

export interface RecordedRequest {
  method: string;
  path: string;
  token: string | null;
  body: unknown;
  credentials?: RequestCredentials;
}

export function createAuthTestServer(apiBaseUrl: string) {
  const accounts = new Map<string, TestAccount>();
  const sessions = new Map<string, string>(); // token -> account id
  const oauthCodes = new Map<string, { accountId: string; isNewUser: boolean; notice?: string }>();
  const requests: RecordedRequest[] = [];
  let tokenCounter = 0;

  const state = {
    online: true,
    /** When set, every request is answered with this status (e.g. 503). */
    status: null as number | null,
    providers: { google: false, apple: false, standIn: false },
    /** Extra latency hook: awaited before each reply. */
    gate: null as Promise<void> | null,
    /** Per-path failures: the path answers with this status and an empty body. */
    failing: new Map<string, number>(),
  };

  const userPayload = (account: TestAccount) => ({
    id: account.id,
    email: account.email,
    name: account.name,
    username: account.name,
    student_type: account.studentType,
    emailVerified: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  const newSession = (account: TestAccount): string => {
    tokenCounter += 1;
    const token = `token-${account.id}-${tokenCounter}`;
    sessions.set(token, account.id);
    return token;
  };

  const accountFor = (token: string | null): TestAccount | null => {
    const id = token ? sessions.get(token) : undefined;
    return id ? accounts.get(id) ?? null : null;
  };

  type Reply = { status: number; body: unknown };

  const route = (request: RecordedRequest): Reply => {
    const { method, path, token } = request;
    const body = (request.body ?? {}) as Record<string, unknown>;

    const forced = state.failing.get(path);
    if (forced !== undefined) {
      return { status: forced, body: {} };
    }

    if (state.status !== null) {
      return { status: state.status, body: { error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true } } };
    }

    if (method === 'POST' && path === '/auth/sign-in/email') {
      const account = [...accounts.values()].find((entry) => entry.email === body.email && entry.password === body.password);
      if (!account) return { status: 400, body: { error: { message: 'Invalid email or password' } } };
      return { status: 200, body: { token: newSession(account), user: userPayload(account) } };
    }

    if (method === 'POST' && path === '/auth/sign-up/email') {
      if ([...accounts.values()].some((entry) => entry.email === body.email)) {
        return { status: 400, body: { error: { message: 'An account with this email already exists' } } };
      }
      const account: TestAccount = {
        id: `user-${accounts.size + 1}`,
        email: String(body.email),
        password: String(body.password),
        name: String(body.name ?? ''),
        studentType: typeof body.studentType === 'string' ? body.studentType : null,
        tier: 'premium',
      };
      accounts.set(account.id, account);
      // Like the real endpoint, the reply carries the bare auth user (no study level).
      return { status: 200, body: { token: newSession(account), user: { id: account.id, email: account.email, name: account.name, createdAt: '2026-01-01T00:00:00.000Z' } } };
    }

    if (method === 'GET' && path === '/auth/get-session') {
      const account = accountFor(token);
      if (!account || !token) return { status: 200, body: null };
      return { status: 200, body: { token, user: userPayload(account), session: { id: `s-${token}`, token, userId: account.id, expiresAt: '2027-01-01T00:00:00.000Z' } } };
    }

    if (method === 'POST' && path === '/auth/session/extend-session') {
      const account = accountFor(token);
      if (!account || !token) return { status: 401, body: { error: { message: 'Session expired' } } };
      return { status: 200, body: { token, user: userPayload(account) } };
    }

    if (method === 'POST' && path === '/auth/sign-out') {
      if (token) sessions.delete(token);
      return { status: 200, body: { success: true } };
    }

    if (method === 'GET' && path === '/auth/providers') {
      return { status: 200, body: state.providers };
    }

    if (method === 'POST' && path === '/oauth/web/exchange') {
      const grant = oauthCodes.get(String(body.code));
      if (!grant) return { status: 400, body: { error: { message: 'Invalid or expired code', code: 'INVALID_CODE' } } };
      oauthCodes.delete(String(body.code)); // single use
      const account = accounts.get(grant.accountId);
      if (!account) return { status: 400, body: { error: { message: 'Invalid or expired code' } } };
      return { status: 200, body: { token: newSession(account), user: userPayload(account), isNewUser: grant.isNewUser, notice: grant.notice } };
    }

    // Everything below needs a session.
    const account = accountFor(token);
    if (!account) return { status: 401, body: { error: { message: 'Not authenticated' } } };

    if (method === 'GET' && path === '/user/subscription') {
      return { status: 200, body: { tier: account.tier, expiresAt: null } };
    }
    if (method === 'PUT' && path === '/user/profile') {
      if (typeof body.studentType === 'string') account.studentType = body.studentType;
      if (typeof body.name === 'string') account.name = body.name;
      return { status: 200, body: { success: true } };
    }
    return { status: 404, body: { error: { message: 'Not found' } } };
  };

  const bearer = (value: unknown): string | null =>
    typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : null;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const path = url.startsWith(apiBaseUrl) ? url.slice(apiBaseUrl.length).split('?')[0] : url;
    const headers = (init.headers ?? {}) as Record<string, string>;
    const request: RecordedRequest = {
      method: (init.method ?? 'GET').toUpperCase(),
      path,
      token: bearer(headers.Authorization),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      credentials: init.credentials,
    };
    requests.push(request);
    if (state.gate) await state.gate;
    if (!state.online) throw new TypeError('Failed to fetch');
    if (path === '/feature-flags') {
      return new Response(JSON.stringify({ flags: [{ id: 'web-login-enabled', name: 'Web login', description: '', enabled: true }] }), { status: 200 });
    }
    const reply = route(request);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  });

  const axiosAdapter: AxiosAdapter = async (config) => {
    const request: RecordedRequest = {
      method: (config.method ?? 'get').toUpperCase(),
      path: String(config.url ?? '').split('?')[0],
      token: bearer(config.headers?.Authorization),
      body: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
    };
    requests.push(request);
    if (state.gate) await state.gate;
    if (!state.online) throw new AxiosError('Network Error', 'ERR_NETWORK', config, {});
    const reply = route(request);
    const response = { status: reply.status, statusText: String(reply.status), data: reply.body, headers: {}, config };
    if (reply.status >= 200 && reply.status < 300) return response;
    throw new AxiosError(`Request failed with status code ${reply.status}`, 'ERR_BAD_RESPONSE', config, {}, response);
  };

  return {
    state,
    requests,
    fetchMock,
    axiosAdapter,
    addAccount(account: Partial<TestAccount> & { id: string }): TestAccount {
      const full: TestAccount = {
        email: `${account.id}@example.com`,
        password: 'Passw0rd!',
        name: account.id,
        studentType: 'high_school',
        tier: 'premium',
        ...account,
      };
      accounts.set(full.id, full);
      return full;
    },
    account(id: string): TestAccount | undefined {
      return accounts.get(id);
    },
    /** What the server-side OAuth flow hands the browser in `/auth/callback#code=…`. */
    issueOAuthCode(accountId: string, options: { isNewUser?: boolean; notice?: string } = {}): string {
      const code = `code-${accountId}-${oauthCodes.size + 1}-${Math.random().toString(36).slice(2)}`;
      oauthCodes.set(code, { accountId, isNewUser: options.isNewUser ?? false, notice: options.notice });
      return code;
    },
    /** Server-side: the session behind `token` is gone (expired or revoked elsewhere). */
    revoke(token: string): void {
      sessions.delete(token);
    },
    hasSession(token: string): boolean {
      return sessions.has(token);
    },
    requestsTo(path: string): RecordedRequest[] {
      return requests.filter((request) => request.path === path);
    },
  };
}

export type AuthTestServer = ReturnType<typeof createAuthTestServer>;
