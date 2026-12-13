/**
 * Which requests the service worker answers, and how. Pure functions with no
 * worker globals, so the rules can be unit tested; `src/sw.ts` applies them.
 *
 * The worker is deliberately narrow. It serves the app shell and the built
 * assets so the app opens with no network, and it keeps the web fonts. It
 * never touches API traffic: offline data comes from IndexedDB (`@/sync`),
 * and a cached API response would be a second, stale source of truth.
 */

/** How long a navigation may wait for the network before the cached shell is used. */
export const NAVIGATION_TIMEOUT_MS = 3000;

export const FONT_STYLESHEET_HOST = 'fonts.googleapis.com';
export const FONT_FILE_HOST = 'fonts.gstatic.com';

/**
 * Sections that `scripts/build-seo.mjs` prerenders to real HTML files, plus
 * the admin dashboard that is served from the same host. They are documents
 * of their own, not routes of the single-page app, so the app shell must
 * never be served in their place.
 */
const NON_APP_SECTIONS = /^\/(?:api|blog|for|compare|tools|press|og|admin|assets)(?:\/|$)/;

export type RouteKind =
  /** Not ours: the browser handles it as if there were no worker. */
  | 'ignore'
  /** A page load of the app: network first, cached shell on failure or timeout. */
  | 'navigation'
  /** A precached build file: cache first. */
  | 'precached'
  /** A hashed build file this worker did not precache (another build's): any cache, then network. */
  | 'build-asset'
  /** Google Fonts stylesheet: stale-while-revalidate. */
  | 'font-stylesheet'
  /** Google Fonts file: immutable, cache first. */
  | 'font-file';

export interface RequestFacts {
  method: string;
  url: string;
  /** `Request.mode`; `'navigate'` for page loads. */
  mode: string;
  /** True when the request carries a Range header (media seeking); never answered from cache. */
  hasRange?: boolean;
}

/** True for paths the single-page app renders (so the cached shell is a correct answer). */
export function isAppPath(pathname: string): boolean {
  if (NON_APP_SECTIONS.test(pathname)) return false;
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  // /sitemap.xml, /robots.txt, /llms.txt … are files. /index.html is the shell itself.
  if (lastSegment.includes('.') && !lastSegment.endsWith('.html')) return false;
  return true;
}

export function classifyRequest(request: RequestFacts, origin: string, precached: ReadonlySet<string>): RouteKind {
  if (request.method !== 'GET') return 'ignore';

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return 'ignore';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'ignore';

  if (url.origin !== origin) {
    // The API may live on another origin (api.…): it falls through here with
    // every other third party. Only the two font hosts are handled.
    if (url.protocol !== 'https:') return 'ignore';
    if (url.hostname === FONT_STYLESHEET_HOST) return 'font-stylesheet';
    if (url.hostname === FONT_FILE_HOST) return 'font-file';
    return 'ignore';
  }

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return 'ignore';
  if (request.hasRange) return 'ignore';

  if (request.mode === 'navigate') return isAppPath(url.pathname) ? 'navigation' : 'ignore';

  if (precached.has(precacheKey(url.href))) return 'precached';
  if (url.pathname.startsWith('/assets/')) return 'build-asset';
  return 'ignore';
}

/** Cache key of a URL: without the fragment, which is never sent to a server. */
export function precacheKey(href: string): string {
  const url = new URL(href);
  url.hash = '';
  return url.href;
}

export interface PrecacheEntry {
  url: string;
  /** null when the file name already carries a content hash. */
  revision: string | null;
}

/** Absolute URLs of the precache manifest, resolved against the worker's scope. */
export function resolvePrecache(manifest: ReadonlyArray<PrecacheEntry | string>, scope: string): Array<{ url: string; revision: string | null }> {
  const seen = new Set<string>();
  const entries: Array<{ url: string; revision: string | null }> = [];
  for (const item of manifest) {
    const entry = typeof item === 'string' ? { url: item, revision: null } : item;
    const url = precacheKey(new URL(entry.url, scope).href);
    if (seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, revision: entry.revision ?? null });
  }
  return entries;
}

/**
 * Stable name for one build's precache. A new build gets a new cache, filled
 * completely while the previous worker keeps serving the previous one, so a
 * page never sees a mix of two builds.
 */
export function precacheName(entries: ReadonlyArray<{ url: string; revision: string | null }>): string {
  // FNV-1a over the manifest; collisions only need to be unlikely between consecutive builds.
  let hash = 0x811c9dc5;
  const text = entries.map((entry) => `${entry.url}\u0000${entry.revision ?? ''}`).join('\u0001');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${PRECACHE_PREFIX}${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export const PRECACHE_PREFIX = 'brainlift-precache-';
export const FONT_CACHE = 'brainlift-fonts-v1';
/** Caches written by the hand-rolled worker this one replaces. */
export const LEGACY_CACHES = ['brainlift-v1', 'brainlift-v2', 'notification-sync'];

/** Caches to delete when the worker for `current` takes over. */
export function staleCaches(cacheNames: ReadonlyArray<string>, current: string): string[] {
  return cacheNames.filter(
    (name) => (name.startsWith(PRECACHE_PREFIX) && name !== current) || LEGACY_CACHES.includes(name),
  );
}

/**
 * Whether a network answer to a navigation should be shown, or the cached
 * shell used instead. A server error page is no better than being offline —
 * the app can still open and work from the device.
 */
export function isUsableNavigationResponse(response: { status: number; type: string }): boolean {
  // The browser follows redirects itself for navigations (redirect: 'manual').
  if (response.type === 'opaqueredirect') return true;
  return response.status > 0 && response.status < 500;
}

/** Where a notification click should take the student. */
export function notificationTarget(data: Record<string, unknown> | null | undefined, action?: string): string | null {
  const payload = data ?? {};
  const navigation = payload.navigation as { screen?: string; params?: { quizId?: string; deckId?: string } } | undefined;
  let url = '/dashboard';

  if (payload.type === 'quiz_completed') {
    url = '/quizzes';
  } else if (payload.type === 'content_shared') {
    if (navigation?.screen === 'QuizDetails' && navigation.params?.quizId) {
      url = `/quiz/${navigation.params.quizId}/take`;
    } else if (navigation?.screen === 'FlashcardDeck' && navigation.params?.deckId) {
      url = `/flashcards/${navigation.params.deckId}/study`;
    } else if (typeof payload.share_url === 'string') {
      url = payload.share_url;
    }
  } else if (payload.type === 'study_reminder') {
    url = '/flashcards';
  } else if (payload.type === 'achievement_unlocked') {
    url = '/profile';
  } else if (typeof payload.url === 'string') {
    url = payload.url;
  }

  if (action === 'dismiss') return null;
  if (action && action !== 'view') {
    const actions = payload.actions as Record<string, unknown> | undefined;
    const target = actions?.[action];
    if (typeof target === 'string') url = target;
  }
  return url;
}
