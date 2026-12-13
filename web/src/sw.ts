/// <reference lib="webworker" />
/**
 * BrainLift service worker.
 *
 * Built by vite-plugin-pwa (`injectManifest`): the list of build files is
 * substituted for `self.__WB_MANIFEST`. What it does and does not answer is
 * decided in `src/pwa/routing.ts`:
 *
 *   - app shell + built JS/CSS/fonts/icons: precached, so the app opens offline;
 *   - page loads: network first, cached shell after a failure or 3 s (a
 *     captive portal or dead Wi-Fi never resolves, it just hangs);
 *   - Google Fonts: kept after first use;
 *   - `/api/…` and every other origin: never intercepted. Offline data is
 *     IndexedDB's job (`@/sync`), not this file's.
 *
 * A new build installs next to the running one and WAITS. The page shows
 * "Update available" and only `SKIP_WAITING` (the Reload button) or closing
 * every tab lets it take over, so nobody is reloaded in the middle of a quiz.
 */
import {
  classifyRequest,
  FONT_CACHE,
  FONT_FILE_HOST,
  FONT_STYLESHEET_HOST,
  isUsableNavigationResponse,
  NAVIGATION_TIMEOUT_MS,
  notificationTarget,
  precacheKey,
  precacheName,
  resolvePrecache,
  staleCaches,
  type PrecacheEntry,
} from './pwa/routing';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<PrecacheEntry | string> };

const scope = self.registration.scope;
const origin = self.location.origin;
const entries = resolvePrecache(self.__WB_MANIFEST, scope);
const PRECACHE = precacheName(entries);
const precachedUrls: ReadonlySet<string> = new Set(entries.map((entry) => entry.url));
const SHELL_URL = precacheKey(new URL('index.html', scope).href);

const MATCH: CacheQueryOptions = { ignoreVary: true };
const INSTALL_CONCURRENCY = 6;
const FONT_TIMEOUT_MS = 4000;

// ───────────────────────────── install / activate ─────────────────────────────

/** Safari refuses to use a redirected response for a navigation; re-wrap it as a plain one. */
async function withoutRedirect(response: Response): Promise<Response> {
  if (!response.redirected) return response;
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function precacheOne(cache: Cache, entry: { url: string; revision: string | null }): Promise<void> {
  if (await cache.match(entry.url, MATCH)) return;

  if (entry.revision === null) {
    // The name carries a content hash, so a copy from an earlier build's cache is the same bytes.
    const existing = await caches.match(entry.url, MATCH);
    if (existing && existing.ok) {
      await cache.put(entry.url, existing);
      return;
    }
  }

  // `reload` skips the HTTP cache: a stale index.html here would pin the app to an old build.
  const response = await fetch(new Request(entry.url, { cache: 'reload', credentials: 'same-origin' }));
  if (!response.ok) throw new Error(`Precache failed for ${entry.url}: ${response.status}`);
  await cache.put(entry.url, await withoutRedirect(response));
}

async function precacheAll(): Promise<void> {
  const cache = await caches.open(PRECACHE);
  const queue = [...entries];
  // Any failure rejects install; the browser retries on the next visit and the
  // files already stored are skipped then.
  const workers = Array.from({ length: Math.min(INSTALL_CONCURRENCY, queue.length) }, async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      await precacheOne(cache, entry);
    }
  });
  await Promise.all(workers);
}

self.addEventListener('install', (event) => {
  // No skipWaiting here: an update waits for the page to ask (see the header comment).
  event.waitUntil(precacheAll());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(staleCaches(names, PRECACHE).map((name) => caches.delete(name)));
      // Take over pages that loaded before the first install, so the very
      // first visit is already offline-capable without a reload.
      await self.clients.claim();
    })(),
  );
});

// ───────────────────────────── fetch ─────────────────────────────

async function fromPrecache(url: string): Promise<Response | undefined> {
  const cache = await caches.open(PRECACHE);
  return cache.match(url, MATCH);
}

function fetchWithTimeout(request: Request, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function handleNavigation(request: Request): Promise<Response> {
  try {
    const response = await fetchWithTimeout(request, NAVIGATION_TIMEOUT_MS);
    if (isUsableNavigationResponse(response)) return response;
  } catch {
    // Offline, timed out, DNS failure, captive portal: all the same to the student.
  }
  const shell = (await fromPrecache(SHELL_URL)) ?? (await caches.match(SHELL_URL, MATCH));
  if (shell) return shell;
  // Nothing cached (storage was cleared): the network is the only option left.
  return fetch(request);
}

async function handlePrecached(request: Request): Promise<Response> {
  const cached = await fromPrecache(precacheKey(request.url));
  return cached ?? fetch(request);
}

async function handleBuildAsset(request: Request): Promise<Response> {
  // A page from a newer build can be running under this worker while the next
  // worker waits; that worker's cache already holds the files the page needs.
  const cached = await caches.match(precacheKey(request.url), MATCH);
  return cached ?? fetch(request);
}

/** Fonts are fetched in CORS mode so the stored response is a real one, not an opaque blob that costs megabytes of quota. */
function fontRequest(url: string): Request {
  return new Request(url, { mode: 'cors', credentials: 'omit' });
}

async function refreshFont(url: string): Promise<Response> {
  // The stylesheet is render-blocking: on dead Wi-Fi an unanswered request
  // would hold the first paint, so give up and let the fallback fonts show.
  const response = await fetchWithTimeout(fontRequest(url), FONT_TIMEOUT_MS);
  if (response.ok) {
    const cache = await caches.open(FONT_CACHE);
    await cache.put(url, response.clone());
  }
  return response;
}

async function handleFontFile(request: Request): Promise<Response> {
  const cache = await caches.open(FONT_CACHE);
  const cached = await cache.match(request.url, MATCH);
  return cached ?? refreshFont(request.url);
}

async function handleFontStylesheet(event: FetchEvent): Promise<Response> {
  const cache = await caches.open(FONT_CACHE);
  const cached = await cache.match(event.request.url, MATCH);
  const refreshed = refreshFont(event.request.url);
  if (cached) {
    event.waitUntil(refreshed.catch(() => undefined));
    return cached;
  }
  return refreshed;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const kind = classifyRequest(
    { method: request.method, url: request.url, mode: request.mode, hasRange: request.headers.has('range') },
    origin,
    precachedUrls,
  );

  switch (kind) {
    case 'navigation':
      event.respondWith(handleNavigation(request));
      break;
    case 'precached':
      event.respondWith(handlePrecached(request));
      break;
    case 'build-asset':
      event.respondWith(handleBuildAsset(request));
      break;
    case 'font-file':
      event.respondWith(handleFontFile(request));
      break;
    case 'font-stylesheet':
      event.respondWith(handleFontStylesheet(event));
      break;
    default:
      // Not answered: the request goes to the network exactly as without a worker.
      break;
  }
});

// ───────────────────────────── messages ─────────────────────────────

async function keepFonts(urls: unknown): Promise<void> {
  if (!Array.isArray(urls)) return;
  const cache = await caches.open(FONT_CACHE);
  await Promise.all(
    urls.map(async (value) => {
      try {
        const url = new URL(String(value));
        if (url.protocol !== 'https:' || (url.hostname !== FONT_STYLESHEET_HOST && url.hostname !== FONT_FILE_HOST)) return;
        if (await cache.match(url.href, MATCH)) return;
        await refreshFont(url.href);
      } catch {
        // Best effort: the font is fetched again the next time it is used.
      }
    }),
  );
}

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; urls?: unknown } | null;
  if (!data) return;
  if (data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  } else if (data.type === 'KEEP_FONTS') {
    // The page loaded its fonts before this worker controlled it (first
    // visit); it sends their URLs so they are available offline from now on.
    event.waitUntil(keepFonts(data.urls));
  }
});

// ───────────────────────────── push notifications ─────────────────────────────

interface PushPayload {
  title?: string;
  body?: string;
  icon?: string;
  badge?: string;
  image?: string;
  tag?: string;
  data?: Record<string, unknown>;
  requireInteraction?: boolean;
  actions?: Array<{ action: string; title: string; icon?: string }>;
}

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload: PushPayload;
  try {
    payload = event.data.json() as PushPayload;
  } catch {
    payload = { title: 'BrainLift', body: event.data.text() };
  }

  // `image`, `actions`, `vibrate` and `timestamp` are valid for worker
  // notifications but missing from the DOM typings.
  const options: NotificationOptions & Record<string, unknown> = {
    body: payload.body || 'You have a new notification',
    icon: payload.icon || '/icon-192x192.png',
    badge: payload.badge || '/icon-96x96.png',
    image: payload.image,
    tag: payload.tag || 'brainlift-notification',
    data: payload.data || {},
    requireInteraction: payload.requireInteraction || false,
    actions: payload.actions || [],
    vibrate: [200, 100, 200],
    timestamp: Date.now(),
  };

  event.waitUntil(self.registration.showNotification(payload.title || 'BrainLift', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const target = notificationTarget(event.notification.data as Record<string, unknown> | null, event.action || undefined);
  if (!target) return;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (!client.url.startsWith(origin)) continue;
        try {
          await client.focus();
          // Rejects for a window this worker does not control yet; open a new one then.
          await client.navigate(target);
          return;
        } catch {
          break;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
