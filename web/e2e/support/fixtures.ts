/**
 * Fixtures and helpers every spec uses. Import `test` and `expect` from here,
 * never from '@playwright/test' directly:
 *
 *   import { test, expect, waitForSynced, goOffline } from './support/fixtures';
 *
 * e2e/README.md describes what each one is for.
 */
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test as base, expect, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Route } from '@playwright/test';
import { readStackState, serverDir, stackConfig } from './stack.mjs';

export { expect };

// ───────────────────────────── the running stack ─────────────────────────────

export interface StackInfo {
  /** Origin of the web app, e.g. http://localhost:4611 (also Playwright's baseURL). */
  webUrl: string;
  /** Origin of the server, e.g. http://localhost:4610. */
  apiUrl: string;
  /** Base of every API route, e.g. http://localhost:4610/api. */
  apiBase: string;
  databaseUrl: string;
  /** Directory the server stores uploaded files in. */
  storageDir: string;
}

let cachedStack: StackInfo | null = null;

/** URLs of the stack this run talks to (started by global setup, or by hand). */
export function getStack(): StackInfo {
  if (cachedStack) return cachedStack;
  const config = stackConfig();
  const state = readStackState(config);
  if (!state?.ready || !state.databaseUrl) {
    throw new Error(`No running E2E stack for port base ${config.portBase}. Run the specs through "npx playwright test" (see e2e/README.md).`);
  }
  cachedStack = {
    webUrl: state.webUrl,
    apiUrl: state.apiUrl,
    apiBase: state.apiBase,
    databaseUrl: state.databaseUrl,
    storageDir: state.storageDir,
  };
  return cachedStack;
}

// ───────────────────────────── database ─────────────────────────────

interface PgPool {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): void;
}

export interface Db {
  /** Runs a statement on the stack's database and returns its rows. */
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /** First row, or null. */
  one<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | null>;
}

function createPool(databaseUrl: string): PgPool {
  // `pg` is a dependency of the server, not of the web app.
  const serverRequire = createRequire(path.join(serverDir, 'package.json'));
  const pg = serverRequire('pg') as { Pool: new (options: { connectionString: string; max: number }) => PgPool };
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  pool.on('error', () => {});
  return pool;
}

// ───────────────────────────── users ─────────────────────────────

/** Storage keys of a signed-in browser: TOKEN_KEY, USER_KEY and SIGNED_OUT_KEY in web/src/config/constants.ts. */
export const STORAGE_KEYS = {
  token: 'authToken',
  user: 'user_data',
  signedOut: 'brainlift:signed-out',
  deviceId: 'brainlift:device-id',
} as const;

/** Name of the session cookie the server sets at sign-in. */
export const SESSION_COOKIE = 'better-auth.session_token';

export type Tier = 'free' | 'premium' | 'ultra';

/** The user record as the web app keeps it in localStorage (`normalizeUser` in web/src/services/auth.service.ts). */
export interface StoredUser {
  id: string;
  email: string;
  name: string;
  username: string;
  studentType: string;
  student_type: string;
  createdAt: string;
  emailVerified: boolean;
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  name: string;
  /** Session token of the session created at sign-up. */
  token: string;
  /** What a signed-in browser stores for this user. */
  user: StoredUser;
  tier: Tier;
  /** The client address this user's direct API calls are counted under by the rate limiter. */
  clientAddress: string;
}

export interface CreateUserOptions {
  name?: string;
  /** Must be an @example.com / @example.test address. Default: a unique one. */
  email?: string;
  password?: string;
  /** Study level; `null` leaves it unset, as for a brand-new Google/Apple account. Default 'high_school'. */
  studentType?: 'elementary' | 'middle_school' | 'high_school' | 'college' | 'adult' | null;
  /**
   * Subscription tier. The web app is for subscribers: a 'free' account sees
   * the paywall and the server answers its feature requests with 402.
   * Default 'premium'.
   */
  tier?: Tier;
}

function uniqueId(): string {
  return crypto.randomBytes(6).toString('hex');
}

/** A password the sign-up form accepts: upper and lower case, a digit, a symbol, no obvious sequence. */
export function generatePassword(): string {
  const alphabet = 'ACEGJLNQSUWYbdfhkmprtvxz2468';
  const bytes = crypto.randomBytes(14);
  const body = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
  return `Kq7!${body}`;
}

function randomClientAddress(): string {
  const [a, b, c] = crypto.randomBytes(3);
  return `10.${a}.${b}.${(c % 254) + 1}`;
}

function toStoredUser(raw: Record<string, unknown>, fallback: { email: string; name: string }): StoredUser {
  const text = (...values: unknown[]): string => {
    for (const value of values) if (typeof value === 'string' && value.length > 0) return value;
    return '';
  };
  const email = text(raw.email, fallback.email);
  const name = text(raw.name, raw.full_name, fallback.name);
  const studentType = text(raw.studentType, raw.student_type);
  return {
    id: String(raw.id),
    email,
    name,
    username: text(raw.username, name, email.split('@')[0]),
    studentType,
    student_type: studentType,
    createdAt: text(raw.createdAt) || new Date().toISOString(),
    emailVerified: raw.emailVerified === true,
  };
}

// ───────────────────────────── direct API access ─────────────────────────────

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  /** Parsed JSON body, or the text when the body was not JSON. */
  data: T;
  headers: Headers;
}

export interface ApiRequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Bearer token to send; `null` sends none. Default: the user's sign-up session. */
  token?: string | null;
}

/** One item as the server stores it (`Change` in docs/OFFLINE_SYNC.md §4.3). */
export interface SyncRecord {
  entity: 'deck' | 'card' | 'quiz';
  id: string;
  version: number;
  deleted: boolean;
  data: Record<string, unknown>;
}

export interface SyncResult {
  opId: string;
  status: 'applied' | 'merged' | 'noop' | 'duplicate' | 'conflict' | 'rejected';
  record?: SyncRecord;
  records?: SyncRecord[];
  conflict?: Record<string, unknown>;
  error?: { code: string; message: string };
  originalStatus?: string;
}

export interface SyncSnapshot {
  /** Every item the account has, deleted ones included, at its latest version. */
  changes: SyncRecord[];
  /** Open conflicts. */
  conflicts: Array<Record<string, unknown>>;
  cursor: number;
}

/** An operation for `push`. `opId` and `at` are filled in when left out. */
export type SyncOpInput = { kind: string; opId?: string; at?: string } & Record<string, unknown>;

export interface SeedCard {
  question: string;
  answer: string;
}

export interface SeedQuestion {
  id?: string;
  question: string;
  options: string[];
  /** Index into `options`. */
  correctAnswer: number;
  explanation?: string;
}

export interface ServerDeck {
  id: string;
  name: string;
  data: Record<string, unknown>;
  /** Live cards in position order. */
  cards: Array<{ id: string; question: string; answer: string; position: number; data: Record<string, unknown> }>;
}

export interface ServerQuiz {
  id: string;
  title: string;
  questions: SeedQuestion[];
  data: Record<string, unknown>;
}

export interface ApiClient {
  request<T = unknown>(method: string, path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  get<T = unknown>(path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  post<T = unknown>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  put<T = unknown>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  delete<T = unknown>(path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>>;
  /** POST /api/sync/push as this client's device. Throws unless the server answers 200. */
  push(ops: SyncOpInput[]): Promise<SyncResult[]>;
  /** Everything the server holds for the account (GET /api/sync/pull from 0, all pages). */
  pull(): Promise<SyncSnapshot>;
  /** Creates a deck with cards on the server, as another device would. */
  seedDeck(input?: { name?: string; cards?: SeedCard[]; category?: string | null; tags?: string[] }): Promise<{ id: string; name: string; cardIds: string[] }>;
  /** Creates a quiz on the server, as another device would. */
  seedQuiz(input?: { title?: string; questions?: SeedQuestion[]; description?: string | null }): Promise<{ id: string; title: string; questionIds: string[] }>;
  /** The account's live decks with their live cards, read from the server. */
  decks(): Promise<ServerDeck[]>;
  /** The account's live quizzes, read from the server. */
  quizzes(): Promise<ServerQuiz[]>;
}

export interface ApiClientOptions {
  /** Device this client pushes as. Default: one fixed "another device" per user. */
  deviceId?: string;
  deviceLabel?: string;
}

function createApiClient(stack: StackInfo, user: Pick<TestUser, 'token' | 'clientAddress' | 'id'>, options: ApiClientOptions = {}): ApiClient {
  const deviceId = options.deviceId ?? `e2e-api-${user.id}`;
  const deviceLabel = options.deviceLabel ?? 'E2E API client';

  const request = async <T>(method: string, route: string, requestOptions: ApiRequestOptions = {}): Promise<ApiResponse<T>> => {
    const token = requestOptions.token === undefined ? user.token : requestOptions.token;
    const headers: Record<string, string> = {
      // As a browser on the web app would send it: the server applies the same CORS and paywall rules.
      Origin: stack.webUrl,
      'X-Forwarded-For': user.clientAddress,
      ...(requestOptions.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...requestOptions.headers,
    };
    const url = route.startsWith('http') ? route : `${stack.apiBase}${route.startsWith('/') ? '' : '/'}${route}`;
    const response = await fetch(url, {
      method,
      headers,
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
    });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      /* not JSON: keep the text */
    }
    return { status: response.status, ok: response.ok, data: data as T, headers: response.headers };
  };

  const push = async (ops: SyncOpInput[]): Promise<SyncResult[]> => {
    const prepared = ops.map((op) => ({ opId: crypto.randomUUID(), at: new Date().toISOString(), ...op }));
    const response = await request<{ results: SyncResult[] }>('POST', '/sync/push', { body: { deviceId, deviceLabel, ops: prepared } });
    if (!response.ok) throw new Error(`POST /sync/push answered ${response.status}: ${JSON.stringify(response.data)}`);
    return response.data.results;
  };

  const pull = async (): Promise<SyncSnapshot> => {
    const latest = new Map<string, SyncRecord>();
    let conflicts: Array<Record<string, unknown>> = [];
    let cursor = 0;
    for (let page = 0; page < 200; page += 1) {
      const response = await request<{ changes: SyncRecord[]; conflicts: Array<Record<string, unknown>>; cursor: number; hasMore: boolean }>(
        'GET',
        `/sync/pull?cursor=${cursor}&limit=500`,
      );
      if (!response.ok) throw new Error(`GET /sync/pull answered ${response.status}: ${JSON.stringify(response.data)}`);
      for (const change of response.data.changes) latest.set(`${change.entity}:${change.id}`, change);
      conflicts = response.data.conflicts;
      cursor = response.data.cursor;
      if (!response.data.hasMore) break;
    }
    return { changes: [...latest.values()], conflicts, cursor };
  };

  const expectApplied = (results: SyncResult[], what: string): void => {
    const bad = results.filter((result) => result.status !== 'applied');
    if (bad.length > 0) throw new Error(`Seeding ${what} was not applied: ${JSON.stringify(bad)}`);
  };

  return {
    request,
    get: (route, requestOptions) => request('GET', route, requestOptions),
    post: (route, body, requestOptions) => request('POST', route, { ...requestOptions, body }),
    put: (route, body, requestOptions) => request('PUT', route, { ...requestOptions, body }),
    delete: (route, requestOptions) => request('DELETE', route, requestOptions),
    push,
    pull,

    seedDeck: async (input = {}) => {
      const id = crypto.randomUUID();
      const name = input.name ?? `Seeded deck ${uniqueId()}`;
      const now = new Date().toISOString();
      const cards = input.cards ?? [
        { question: 'Seeded question 1', answer: 'Seeded answer 1' },
        { question: 'Seeded question 2', answer: 'Seeded answer 2' },
      ];
      const cardIds = cards.map(() => crypto.randomUUID());
      const ops: SyncOpInput[] = [
        {
          kind: 'put',
          entity: 'deck',
          id,
          patch: { name, category: input.category ?? null, tags: input.tags ?? [], language: null, fileId: null, fileName: null, createdAt: now },
        },
        ...cards.map((card, index) => ({
          kind: 'put',
          entity: 'card',
          id: cardIds[index],
          patch: {
            deckId: id,
            question: card.question,
            answer: card.answer,
            citation: null,
            position: index + 1,
            createdAt: now,
            // A new card is due at once, as when it is created in the app.
            easeFactor: 2.5,
            interval: 1,
            repetitions: 0,
            nextDue: now,
            lastReviewed: null,
          },
        })),
      ];
      expectApplied(await push(ops), 'a deck');
      return { id, name, cardIds };
    },

    seedQuiz: async (input = {}) => {
      const id = crypto.randomUUID();
      const title = input.title ?? `Seeded quiz ${uniqueId()}`;
      const questions = (
        input.questions ?? [
          { question: 'Seeded: 2 + 2 = ?', options: ['3', '4', '5', '6'], correctAnswer: 1 },
          { question: 'Seeded: the capital of France?', options: ['Paris', 'Rome', 'Oslo', 'Bern'], correctAnswer: 0 },
        ]
      ).map((question) => ({ explanation: '', ...question, id: question.id ?? crypto.randomUUID() }));
      expectApplied(
        await push([
          {
            kind: 'put',
            entity: 'quiz',
            id,
            patch: {
              title,
              description: input.description ?? null,
              questions,
              tags: [],
              category: null,
              difficulty: null,
              sourceType: 'manual',
              createdAt: new Date().toISOString(),
            },
          },
        ]),
        'a quiz',
      );
      return { id, title, questionIds: questions.map((question) => question.id) };
    },

    decks: async () => {
      const { changes } = await pull();
      const live = changes.filter((change) => !change.deleted);
      return live
        .filter((change) => change.entity === 'deck')
        .map((deck) => ({
          id: deck.id,
          name: String(deck.data.name ?? ''),
          data: deck.data,
          cards: live
            .filter((change) => change.entity === 'card' && change.data.deckId === deck.id)
            .map((card) => ({
              id: card.id,
              question: String(card.data.question ?? ''),
              answer: String(card.data.answer ?? ''),
              position: Number(card.data.position ?? 0),
              data: card.data,
            }))
            .sort((a, b) => a.position - b.position),
        }));
    },

    quizzes: async () => {
      const { changes } = await pull();
      return changes
        .filter((change) => change.entity === 'quiz' && !change.deleted)
        .map((quiz) => ({
          id: quiz.id,
          title: String(quiz.data.title ?? ''),
          questions: (quiz.data.questions ?? []) as SeedQuestion[],
          data: quiz.data,
        }));
    },
  };
}

// ───────────────────────────── the guard ─────────────────────────────

const ERROR_TEXT = 'An error occurred';

type Pattern = string | RegExp;

interface ContextWatch {
  /** Set once the context's network was cut on purpose; connection errors are expected from then on. */
  networkCut: boolean;
}

/** How a request that could not reach the server shows up in the console (browser, fetch, axios). */
const NETWORK_FAILURE = /net::ERR_|Network Error|ERR_NETWORK|Failed to fetch|ECONNABORTED|timeout of \d+ms exceeded/;

const watched = new WeakMap<BrowserContext, ContextWatch>();
/** Pages a test crashed on purpose (`crashAndReopen`). */
const expectedCrashes = new WeakSet<Page>();

/**
 * Fails the test when a page throws an uncaught error, logs a console error,
 * crashes, or shows the text "An error occurred" — unless the test said the
 * problem is expected. Active in every test automatically.
 */
export class Guard {
  private readonly problems: string[] = [];
  private readonly allowed: Pattern[] = [];
  private errorTextAllowed = false;

  constructor(private readonly stack: StackInfo) {}

  /** Tolerate console errors / uncaught errors whose text matches (substring or RegExp). */
  allow(...patterns: Pattern[]): void {
    this.allowed.push(...patterns);
  }

  /** Tolerate the generic "An error occurred" text for this test. */
  allowErrorText(): void {
    this.errorTextAllowed = true;
  }

  /** What has been recorded so far (for assertions about expected problems). */
  get recorded(): readonly string[] {
    return this.problems;
  }

  private isAllowed(text: string): boolean {
    return this.allowed.some((pattern) => (typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text)));
  }

  private isOurs(url: string): boolean {
    return url.startsWith(this.stack.webUrl) || url.startsWith(this.stack.apiUrl);
  }

  private record(kind: string, text: string, where: string): void {
    if (this.isAllowed(text)) return;
    // Browser stack lines are reworded so the test runner does not take them for its own source files.
    const shown = text.replace(/^\s*at /gm, '      in ');
    this.problems.push(`${kind}: ${shown}${where ? `\n      on ${where}` : ''}`);
  }

  /** Starts watching a context. The default context and `newDevice` contexts are watched already. */
  async watch(context: BrowserContext): Promise<void> {
    if (watched.has(context)) return;
    const state: ContextWatch = { networkCut: false };
    watched.set(context, state);

    context.on('weberror', (webError) => {
      const error = webError.error();
      this.record('Uncaught error', error.stack || error.message, webError.page()?.url() ?? '');
    });

    context.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      const source = message.location().url;
      // Hosts outside this machine are unreachable by design (see playwright.config.ts).
      if (/^Failed to load resource: net::ERR_/.test(text) && source && !this.isOurs(source)) return;
      // After a test cut the network (goOffline, deadNetwork), requests that fail
      // are the point — the browser's own report and the app's log of the same failure.
      if (state.networkCut && NETWORK_FAILURE.test(text)) return;
      this.record('Console error', text, source || message.page()?.url() || '');
    });

    const watchPage = (page: Page): void => {
      page.on('crash', () => {
        if (!expectedCrashes.has(page)) this.record('Page crashed', page.url(), '');
      });
    };
    context.pages().forEach(watchPage);
    context.on('page', watchPage);

    await context.exposeBinding('__e2eErrorText', ({ page }, text: string) => {
      if (!this.errorTextAllowed) this.record('Error text shown', `"${text}"`, page.url());
    });
    await context.addInitScript((needle: string) => {
      let reported = false;
      const report = () => {
        if (reported) return;
        reported = true;
        (window as unknown as { __e2eErrorText?: (text: string) => void }).__e2eErrorText?.(needle);
      };
      const holds = (node: Node | null): boolean => {
        if (!node) return false;
        const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
        if (element && (element.closest('script, style, noscript, template') || element.tagName === 'HEAD')) return false;
        return (node.textContent ?? '').includes(needle);
      };
      new MutationObserver((records) => {
        for (const entry of records) {
          if (entry.type === 'characterData' ? holds(entry.target) : Array.from(entry.addedNodes).some(holds)) {
            report();
            return;
          }
        }
      }).observe(document, { childList: true, subtree: true, characterData: true });
    }, ERROR_TEXT);
  }

  /** Throws if anything unexpected was recorded. Runs by itself at the end of every test. */
  verify(): void {
    if (this.problems.length === 0) return;
    const list = this.problems.map((problem, index) => `  ${index + 1}. ${problem}`).join('\n');
    throw new Error(
      `The page reported ${this.problems.length} problem(s) during this test:\n${list}\n\n` +
        'If one of them is expected, say so in the test with guard.allow(/text/) or guard.allowErrorText().',
    );
  }
}

// ───────────────────────────── network ─────────────────────────────

function markNetworkCut(context: BrowserContext): void {
  const state = watched.get(context);
  if (state) state.networkCut = true;
}

const offlineHandlers = new WeakMap<BrowserContext, (route: Route) => Promise<void>>();

/**
 * The device loses its connection: `navigator.onLine` is false, the `offline`
 * event fires, and every request that needs the network — the page's and the
 * service worker's own — fails at once. What the service worker answers from
 * its cache still works; that is the point of an offline test.
 */
export async function goOffline(context: BrowserContext): Promise<void> {
  markNetworkCut(context);
  if (!offlineHandlers.has(context)) {
    // Chromium's offline switch alone stops applying to the service worker
    // after the page's next navigation (the worker then quietly reaches the
    // server again), so everything that gets as far as the network is also
    // refused here. Requests the worker answers itself never get this far.
    const handler = (route: Route): Promise<void> => route.abort('internetdisconnected');
    offlineHandlers.set(context, handler);
    await context.route('**/*', handler);
  }
  await context.setOffline(true);
}

/** The connection is back (`online` event; the app syncs by itself). */
export async function goOnline(context: BrowserContext): Promise<void> {
  const handler = offlineHandlers.get(context);
  if (handler) {
    offlineHandlers.delete(context);
    await context.unroute('**/*', handler);
  }
  await context.setOffline(false);
}

export interface DeadNetwork {
  /** How many API requests were swallowed so far. */
  readonly blocked: number;
  /** Bring the API back. Requests still hanging fail, as on a connection that finally drops. */
  restore(): Promise<void>;
}

/**
 * Dead Wi-Fi / captive portal: the browser still believes it is online
 * (`navigator.onLine` stays true, no `offline` event) but nothing reaches the
 * API. With `mode: 'hang'` (default) requests never get an answer until the
 * app gives up on them; with `mode: 'fail'` they fail immediately.
 * The web app's own files are not affected.
 */
export async function deadNetwork(context: BrowserContext, options: { mode?: 'hang' | 'fail' } = {}): Promise<DeadNetwork> {
  const mode = options.mode ?? 'hang';
  const { apiUrl } = getStack();
  const hanging = new Set<Route>();
  let blocked = 0;
  let active = true;
  markNetworkCut(context);

  const handler = async (route: Route): Promise<void> => {
    if (!active) {
      await route.fallback();
      return;
    }
    blocked += 1;
    if (mode === 'fail') {
      await route.abort('connectionfailed');
      return;
    }
    hanging.add(route);
  };
  const pattern = `${apiUrl}/**`;
  await context.route(pattern, handler);

  return {
    get blocked() {
      return blocked;
    },
    restore: async () => {
      if (!active) return;
      active = false;
      await context.unroute(pattern, handler);
      await Promise.all([...hanging].map((route) => route.abort('connectionreset').catch(() => {})));
      hanging.clear();
    },
  };
}

// ───────────────────────────── waiting ─────────────────────────────

/**
 * Runs `probe` in the page again and again until it answers 'ok'. Anything
 * else it answers is the reason it is not ready yet, and ends up in the
 * failure message. (`page.waitForFunction` does not wait for an async
 * predicate — a pending promise counts as "true" there — so it cannot be used
 * for anything that reads IndexedDB or asks the service worker.)
 */
async function pollPage<Arg>(page: Page, probe: (arg: Arg) => Promise<string> | string, arg: Arg, what: string, timeout: number): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          return await page.evaluate(probe as (arg: unknown) => Promise<string> | string, arg);
        } catch (error) {
          if (page.isClosed()) throw error;
          // A navigation replaced the document while the probe was running.
          return `the page was busy (${String(error).split('\n')[0]})`;
        }
      },
      { message: what, timeout, intervals: [50, 100, 100, 250] },
    )
    .toBe('ok');
}

/**
 * Waits until everything this page's user changed has reached the server:
 * the device has completed a sync, its outbox holds nothing unsent, no upload
 * is waiting, and the header's save status (when the page has one) says "saved".
 */
export async function waitForSynced(page: Page, options: { timeout?: number } = {}): Promise<void> {
  await pollPage(
    page,
    async ({ userKey }) => {
      const status = document.querySelector('[data-testid="save-status"]');
      if (status && status.getAttribute('data-state') !== 'saved') return `the save status is "${status.getAttribute('data-state')}"`;

      let userId: unknown;
      try {
        userId = (JSON.parse(localStorage.getItem(userKey) ?? 'null') as { id?: unknown } | null)?.id;
      } catch {
        userId = undefined;
      }
      if (typeof userId !== 'string') return 'nobody is signed in on this page';

      // Never open a database that does not exist yet: that would create an
      // empty one and the app could not set up its stores afterwards.
      const name = `brainlift-u-${userId}`;
      const existing = await indexedDB.databases();
      if (!existing.some((entry) => entry.name === name)) return 'the app has not opened its local database yet';

      const database = await new Promise<IDBDatabase | null>((resolve) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => resolve(null);
        open.onblocked = () => resolve(null);
      });
      if (!database) return 'the local database could not be opened';
      try {
        const stores = ['outbox', 'meta', 'uploads'];
        if (!stores.every((store) => database.objectStoreNames.contains(store))) return 'the local database is still being set up';
        const tx = database.transaction(stores, 'readonly');
        const read = <T,>(request: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        const [outbox, uploads, lastSyncedAt] = await Promise.all([
          read(tx.objectStore('outbox').getAll() as IDBRequest<Array<{ acked?: boolean }>>),
          read(tx.objectStore('uploads').getAll() as IDBRequest<Array<{ status?: string }>>),
          read(tx.objectStore('meta').get('lastSyncedAt') as IDBRequest<number | null | undefined>),
        ]);
        // As the app counts them: an acknowledged change and a failed upload are not "still to send".
        const unsent = outbox.filter((entry) => entry.acked !== true).length;
        const uploading = uploads.filter((upload) => upload.status !== 'failed').length;
        if (typeof lastSyncedAt !== 'number') return 'no sync has completed on this device yet';
        if (unsent > 0) return `${unsent} change(s) are still waiting to be sent`;
        if (uploading > 0) return `${uploading} upload(s) are still waiting to be sent`;
        return 'ok';
      } finally {
        database.close();
      }
    },
    { userKey: STORAGE_KEYS.user },
    'Waiting for the page to have everything saved to the server',
    options.timeout ?? 20_000,
  );
}

/**
 * Waits until the service worker has installed (the app shell is in its
 * cache) and controls this page — from then on the page can reload offline.
 */
export async function waitForServiceWorker(page: Page, options: { timeout?: number } = {}): Promise<void> {
  await pollPage(
    page,
    async () => {
      if (!('serviceWorker' in navigator)) return 'this browser has no service workers';
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) return 'no service worker is registered yet';
      if (!registration.active) return 'the service worker is still installing';
      if (navigator.serviceWorker.controller === null) return 'the service worker does not control this page yet';
      return 'ok';
    },
    undefined,
    'Waiting for the service worker to control the page',
    options.timeout ?? 30_000,
  );
}

export type LocalStore = 'entities' | 'outbox' | 'conflicts' | 'attention' | 'drafts' | 'uploads' | 'meta';

/**
 * Everything in one store of the signed-in user's on-device database
 * (IndexedDB `brainlift-u-<userId>`), for assertions about what is kept on
 * the device: `outbox` (changes not yet confirmed), `drafts` (`{ key, value,
 * updatedAt }`), `entities` (local copies), `conflicts`, `attention`,
 * `uploads`. For `meta` the result is one object (`cursor`, `lastSyncedAt`, …).
 * Returns null when the database does not exist. Pass `userId` to read the
 * database of someone who is not signed in on this page any more.
 */
export async function readLocalStore<T = Record<string, unknown>>(page: Page, store: LocalStore, userId?: string): Promise<T[] | null> {
  return page.evaluate(
    async ({ storeName, userKey, forUser }) => {
      let id: unknown = forUser;
      if (typeof id !== 'string') {
        try {
          id = (JSON.parse(localStorage.getItem(userKey) ?? 'null') as { id?: unknown } | null)?.id;
        } catch {
          id = undefined;
        }
      }
      if (typeof id !== 'string') return null;
      const name = `brainlift-u-${id}`;
      if (!(await indexedDB.databases()).some((entry) => entry.name === name)) return null;
      const database = await new Promise<IDBDatabase | null>((resolve) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => resolve(null);
        open.onblocked = () => resolve(null);
      });
      if (!database) return null;
      try {
        if (!database.objectStoreNames.contains(storeName)) return null;
        const objectStore = database.transaction([storeName], 'readonly').objectStore(storeName);
        const read = <R,>(request: IDBRequest<R>) =>
          new Promise<R>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        if (storeName !== 'meta') return (await read(objectStore.getAll())) as unknown[];
        const [keys, values] = await Promise.all([read(objectStore.getAllKeys()), read(objectStore.getAll())]);
        return [Object.fromEntries(keys.map((key, index) => [String(key), values[index]]))];
      } finally {
        database.close();
      }
    },
    { storeName: store, userKey: STORAGE_KEYS.user, forUser: userId },
  ) as Promise<T[] | null>;
}

/** The stored value of one draft (`quiz-take:<id>`, `deck-create`, …), or undefined. */
export async function readDraft<T = unknown>(page: Page, key: string): Promise<T | undefined> {
  const drafts = await readLocalStore<{ key: string; value: T }>(page, 'drafts');
  return drafts?.find((draft) => draft.key === key)?.value;
}

/**
 * Waits until a draft is on the device's disk and `accept` says it holds what
 * the test just did. The app writes drafts a moment (about 120 ms) after the
 * last change, so wait for this before `crashAndReopen`.
 */
export async function waitForDraft<T = unknown>(page: Page, key: string, accept: (value: T) => boolean = () => true, options: { timeout?: number } = {}): Promise<T> {
  let found: T | undefined;
  await expect
    .poll(
      async () => {
        found = await readDraft<T>(page, key);
        return found !== undefined && accept(found);
      },
      { message: `Waiting for the draft "${key}" to be stored on the device`, timeout: options.timeout ?? 10_000, intervals: [50, 100] },
    )
    .toBe(true);
  return found as T;
}

/**
 * The student returns to this tab (a `visibilitychange` to visible), which is
 * one of the moments the app syncs by itself. Without it an idle open page
 * picks up other devices' changes on its 30-second timer.
 */
export async function returnToTab(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/**
 * The tab dies without warning — no `pagehide`, no `beforeunload`, nothing
 * gets a chance to flush — and the student opens the same address again in
 * the same browser. Returns the new page.
 */
export async function crashAndReopen(page: Page): Promise<Page> {
  const context = page.context();
  const url = page.url();
  expectedCrashes.add(page);

  const crashed = new Promise<void>((resolve) => page.once('crash', () => resolve()));
  const session = await context.newCDPSession(page);
  // The renderer is gone before it can answer, so this call never resolves normally.
  session.send('Page.crash').catch(() => {});
  await crashed;
  await page.close({ runBeforeUnload: false }).catch(() => {});

  const reopened = await context.newPage();
  await reopened.goto(url);
  return reopened;
}

// ───────────────────────────── signing in ─────────────────────────────

export interface SignInOptions {
  /** Where to land. Default '/dashboard'. `null`: store the session and stay on a blank same-origin page. */
  route?: string | null;
  /** Session token to sign in with. Default: the user's sign-up session. */
  token?: string;
  /**
   * What to wait for after landing:
   *   'synced' – the app has started, finished its first sync and knows the account's plan (default for subscribers);
   *   'loaded' – the page has loaded (default for 'free' users, who get the paywall and cannot sync);
   */
  waitUntil?: 'synced' | 'loaded';
}

async function signIn(stack: StackInfo, target: BrowserContext | Page, user: TestUser, options: SignInOptions = {}): Promise<Page> {
  const isContext = (value: BrowserContext | Page): value is BrowserContext => 'newPage' in value;
  const context = isContext(target) ? target : target.context();
  const page = isContext(target) ? await context.newPage() : target;
  const token = options.token ?? user.token;

  // What a real sign-in leaves behind: the session cookie on the API origin …
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      url: stack.apiUrl,
      httpOnly: true,
      sameSite: 'Lax',
      expires: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
    },
  ]);
  // … and the token and user record in the web origin's localStorage. Written
  // once, from a same-origin document that does not start the app (an init
  // script would write them again on every load and undo a sign-out).
  await page.goto(`${stack.webUrl}/manifest.json`);
  await page.evaluate(
    ({ keys, sessionToken, storedUser }) => {
      localStorage.setItem(keys.token, sessionToken);
      localStorage.setItem(keys.user, JSON.stringify(storedUser));
      localStorage.removeItem(keys.signedOut);
    },
    { keys: STORAGE_KEYS, sessionToken: token, storedUser: user.user },
  );

  const route = options.route === undefined ? '/dashboard' : options.route;
  if (route === null) return page;

  await page.goto(route);
  const waitUntil = options.waitUntil ?? (user.tier === 'free' ? 'loaded' : 'synced');
  if (waitUntil === 'synced') {
    await waitForSynced(page);
    // The app has also learned the account's plan and remembers it, as on any
    // device that has been used before — an offline start does not ask again.
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), `brainlift:user:${user.id}:tier`), {
        message: 'Waiting for the app to learn the subscription tier',
      })
      .toBe(user.tier);
  }
  return page;
}

// ───────────────────────────── fixtures ─────────────────────────────

export interface Device {
  context: BrowserContext;
  page: Page;
  /** Session token of this device's own sign-in. */
  token: string;
}

export interface NewDeviceOptions extends SignInOptions {
  /** Extra options for the device's browser context (viewport, userAgent, …). */
  contextOptions?: BrowserContextOptions;
}

interface TestFixtures {
  /** URLs of the running stack. */
  stack: StackInfo;
  /** Fails the test on unexpected page errors. Automatic; use it only to allow-list. */
  guard: Guard;
  /** Creates a brand-new student through the server's sign-up endpoint (no UI). */
  createUser: (options?: CreateUserOptions) => Promise<TestUser>;
  /** A fresh subscriber, created on first use. */
  user: TestUser;
  /** The default page, already signed in as `user`, on /dashboard, first sync finished. */
  signedInPage: Page;
  /** Signs a context (new page) or an existing page in as `user`. Returns the page. */
  signInAs: (target: BrowserContext | Page, user: TestUser, options?: SignInOptions) => Promise<Page>;
  /** Another device of the same user: its own browser context, storage, device id and session. */
  newDevice: (user: TestUser, options?: NewDeviceOptions) => Promise<Device>;
  /** Direct calls to the server as `user` (seeding, and checking what really arrived). */
  api: (user: TestUser, options?: ApiClientOptions) => ApiClient;
  /** Changes an account's subscription tier in the database (what a purchase in the mobile app does). */
  setTier: (user: TestUser, tier: Tier) => Promise<void>;
  /** The stack's database, for assertions that need it. */
  db: Db;
}

interface WorkerFixtures {
  dbPool: PgPool;
}

async function createSession(stack: StackInfo, user: TestUser): Promise<string> {
  const response = await createApiClient(stack, user).post<{ token?: string }>(
    '/auth/sign-in/email',
    { email: user.email, password: user.password },
    { token: null },
  );
  if (!response.ok || !response.data?.token) {
    throw new Error(`Could not sign ${user.email} in on a new device: ${response.status} ${JSON.stringify(response.data)}`);
  }
  return response.data.token;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  dbPool: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, provide) => {
      const pool = createPool(getStack().databaseUrl);
      await provide(pool);
      await pool.end();
    },
    { scope: 'worker' },
  ],

  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, provide) => {
    await provide(getStack());
  },

  db: async ({ dbPool }, provide) => {
    const query = async <T,>(text: string, params: unknown[] = []): Promise<T[]> => (await dbPool.query(text, params)).rows as T[];
    await provide({
      query,
      one: async <T,>(text: string, params: unknown[] = []) => (await query<T>(text, params))[0] ?? null,
    });
  },

  guard: [
    async ({ stack }, provide) => {
      const guard = new Guard(stack);
      await provide(guard);
      guard.verify();
    },
    { auto: true },
  ],

  context: async ({ context, guard }, provide) => {
    await guard.watch(context);
    await provide(context);
  },

  setTier: async ({ db }, provide) => {
    await provide(async (user, tier) => {
      const rows = await db.query('UPDATE profiles SET subscription_tier = $2, updated_at = NOW() WHERE id = $1::uuid RETURNING id', [user.id, tier]);
      if (rows.length !== 1) throw new Error(`No profile row for user ${user.id}`);
      user.tier = tier;
    });
  },

  createUser: async ({ stack, db }, provide) => {
    await provide(async (options = {}) => {
      const tag = uniqueId();
      const email = (options.email ?? `e2e-${tag}@example.com`).toLowerCase();
      if (!/@example\.(com|test)$/.test(email)) throw new Error(`Test accounts must use an example.com or example.test address (got ${email})`);
      const password = options.password ?? generatePassword();
      const name = options.name ?? `Student ${tag}`;
      const tier = options.tier ?? 'premium';
      const clientAddress = randomClientAddress();

      const client = createApiClient(stack, { id: tag, token: '', clientAddress });
      const response = await client.post<{ token?: string; user?: Record<string, unknown> }>(
        '/auth/sign-up/email',
        { email, password, name, studentType: options.studentType ?? 'high_school' },
        { token: null },
      );
      if (!response.ok || !response.data?.token || !response.data.user?.id) {
        throw new Error(`Sign-up of ${email} failed: ${response.status} ${JSON.stringify(response.data)}`);
      }
      const stored = toStoredUser(response.data.user, { email, name });

      if (options.studentType === null) {
        await db.query('UPDATE profiles SET student_type = NULL WHERE id = $1::uuid', [stored.id]);
        stored.studentType = '';
        stored.student_type = '';
      }
      if (tier !== 'free') {
        const rows = await db.query('UPDATE profiles SET subscription_tier = $2 WHERE id = $1::uuid RETURNING id', [stored.id, tier]);
        if (rows.length !== 1) throw new Error(`Sign-up of ${email} did not create a profile row`);
      }

      return { id: stored.id, email, password, name, token: response.data.token, user: stored, tier, clientAddress };
    });
  },

  user: async ({ createUser }, provide) => {
    await provide(await createUser());
  },

  signInAs: async ({ stack }, provide) => {
    await provide((target, user, options) => signIn(stack, target, user, options));
  },

  signedInPage: async ({ page, user, stack }, provide) => {
    await signIn(stack, page, user);
    await provide(page);
  },

  newDevice: async ({ browser, guard, stack }, provide) => {
    const contexts: BrowserContext[] = [];
    await provide(async (user, options = {}) => {
      const { contextOptions, ...signInOptions } = options;
      const context = await newWatchedContext(browser, guard, contextOptions);
      contexts.push(context);
      const token = signInOptions.token ?? (await createSession(stack, user));
      const page = await signIn(stack, context, user, { ...signInOptions, token });
      return { context, page, token };
    });
    await Promise.all(contexts.map((context) => context.close().catch(() => {})));
  },

  api: async ({ stack }, provide) => {
    await provide((user, options) => createApiClient(stack, user, options));
  },
});

async function newWatchedContext(browser: Browser, guard: Guard, options?: BrowserContextOptions): Promise<BrowserContext> {
  // Contexts made inside a test take the config's `use` options (baseURL, service workers, viewport).
  const context = await browser.newContext(options);
  await guard.watch(context);
  return context;
}
