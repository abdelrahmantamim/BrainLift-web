import { describe, expect, it } from 'vitest';
import {
  classifyRequest,
  isAppPath,
  isUsableNavigationResponse,
  notificationTarget,
  precacheKey,
  precacheName,
  resolvePrecache,
  staleCaches,
  NAVIGATION_TIMEOUT_MS,
} from './routing';

const ORIGIN = 'https://getbrainlift.app';
const precached = new Set([`${ORIGIN}/index.html`, `${ORIGIN}/assets/index-abc123.js`, `${ORIGIN}/icon-192x192.png`]);

const classify = (url: string, extra: { method?: string; mode?: string; hasRange?: boolean } = {}) =>
  classifyRequest({ method: 'GET', mode: 'cors', url, ...extra }, ORIGIN, precached);

describe('service worker routing', () => {
  it('never answers API requests, on this origin or another', () => {
    expect(classify(`${ORIGIN}/api/sync/pull?cursor=3`)).toBe('ignore');
    expect(classify(`${ORIGIN}/api/auth/get-session`)).toBe('ignore');
    expect(classify(`${ORIGIN}/api`)).toBe('ignore');
    expect(classify(`${ORIGIN}/api/files/1`, { mode: 'navigate' })).toBe('ignore');
    expect(classify('https://api.getbrainlift.app/api/sync/push')).toBe('ignore');
    expect(classify('http://localhost:3001/api/flashcards')).toBe('ignore');
  });

  it('never answers anything but GET', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      expect(classify(`${ORIGIN}/assets/index-abc123.js`, { method })).toBe('ignore');
      expect(classify(`${ORIGIN}/dashboard`, { method, mode: 'navigate' })).toBe('ignore');
    }
  });

  it('leaves other origins and odd schemes alone', () => {
    expect(classify('https://us.i.posthog.com/e/')).toBe('ignore');
    expect(classify('https://cdn.example.com/assets/index-abc123.js')).toBe('ignore');
    expect(classify('chrome-extension://abcdef/content.js')).toBe('ignore');
    expect(classify('data:text/plain,hello')).toBe('ignore');
    expect(classify('not a url')).toBe('ignore');
  });

  it('treats page loads of the app as navigations', () => {
    for (const path of ['/', '/dashboard', '/flashcards', '/flashcards/123/study', '/quiz/9/take', '/auth/login', '/index.html', '/settings?tab=a']) {
      expect(classify(`${ORIGIN}${path}`, { mode: 'navigate' })).toBe('navigation');
    }
  });

  it('does not put the app shell in front of prerendered pages, files or the admin site', () => {
    for (const path of ['/blog', '/blog/', '/blog/spaced-repetition/', '/for/medical-students/', '/compare/anki/', '/tools/pdf-to-flashcards/', '/press/', '/admin', '/admin/users', '/sitemap.xml', '/robots.txt', '/llms.txt', '/blog/rss.xml', '/og/default.png']) {
      expect(classify(`${ORIGIN}${path}`, { mode: 'navigate' })).toBe('ignore');
    }
    expect(isAppPath('/blogger')).toBe(true);
    expect(isAppPath('/forum')).toBe(true);
  });

  it('serves precached files from the cache and other build files from any cache', () => {
    expect(classify(`${ORIGIN}/assets/index-abc123.js`)).toBe('precached');
    expect(classify(`${ORIGIN}/icon-192x192.png`)).toBe('precached');
    expect(classify(`${ORIGIN}/assets/index-abc123.js#x`)).toBe('precached');
    expect(classify(`${ORIGIN}/assets/index-NEWER.js`)).toBe('build-asset');
    // A different query is a different resource.
    expect(classify(`${ORIGIN}/icon-192x192.png?v=2`)).toBe('ignore');
  });

  it('ignores same-origin requests it knows nothing about', () => {
    expect(classify(`${ORIGIN}/og/default.png`)).toBe('ignore');
    expect(classify(`${ORIGIN}/manifest.json`)).toBe('ignore');
    expect(classify(`${ORIGIN}/dashboard`)).toBe('ignore');
  });

  it('never answers a range request from the cache', () => {
    expect(classify(`${ORIGIN}/assets/index-abc123.js`, { hasRange: true })).toBe('ignore');
  });

  it('keeps Google Fonts, and only over https', () => {
    expect(classify('https://fonts.googleapis.com/css2?family=Nunito', { mode: 'no-cors' })).toBe('font-stylesheet');
    expect(classify('https://fonts.gstatic.com/s/nunito/v26/abc.woff2')).toBe('font-file');
    expect(classify('http://fonts.gstatic.com/s/nunito/v26/abc.woff2')).toBe('ignore');
    expect(classify('https://fonts.gstatic.com.evil.example/x.woff2')).toBe('ignore');
  });

  it('waits a few seconds for the network on a navigation, not forever', () => {
    expect(NAVIGATION_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
    expect(NAVIGATION_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it('prefers the cached shell over a server error page', () => {
    expect(isUsableNavigationResponse({ status: 200, type: 'basic' })).toBe(true);
    expect(isUsableNavigationResponse({ status: 404, type: 'basic' })).toBe(true);
    expect(isUsableNavigationResponse({ status: 0, type: 'opaqueredirect' })).toBe(true);
    expect(isUsableNavigationResponse({ status: 500, type: 'basic' })).toBe(false);
    expect(isUsableNavigationResponse({ status: 503, type: 'basic' })).toBe(false);
    expect(isUsableNavigationResponse({ status: 0, type: 'error' })).toBe(false);
  });
});

describe('precache bookkeeping', () => {
  const manifest = [
    { url: 'index.html', revision: 'r1' },
    { url: 'assets/index-abc123.js', revision: null },
    'assets/index-abc123.css',
    { url: 'index.html', revision: 'r1' },
  ];

  it('resolves manifest entries against the scope, without duplicates', () => {
    expect(resolvePrecache(manifest, `${ORIGIN}/`)).toEqual([
      { url: `${ORIGIN}/index.html`, revision: 'r1' },
      { url: `${ORIGIN}/assets/index-abc123.js`, revision: null },
      { url: `${ORIGIN}/assets/index-abc123.css`, revision: null },
    ]);
  });

  it('drops the fragment from a cache key', () => {
    expect(precacheKey(`${ORIGIN}/index.html#top`)).toBe(`${ORIGIN}/index.html`);
    expect(precacheKey(`${ORIGIN}/a.js?v=1`)).toBe(`${ORIGIN}/a.js?v=1`);
  });

  it('names the cache after the build: same files, same name; any change, a new name', () => {
    const entries = resolvePrecache(manifest, `${ORIGIN}/`);
    const name = precacheName(entries);
    expect(name).toMatch(/^brainlift-precache-[0-9a-f]{8}$/);
    expect(precacheName(resolvePrecache(manifest, `${ORIGIN}/`))).toBe(name);
    expect(precacheName(resolvePrecache([{ url: 'index.html', revision: 'r2' }, ...manifest.slice(1)], `${ORIGIN}/`))).not.toBe(name);
    expect(precacheName(resolvePrecache([...manifest, 'assets/extra-1.js'], `${ORIGIN}/`))).not.toBe(name);
  });

  it('removes older builds and the old hand-written worker caches, and nothing else', () => {
    const current = 'brainlift-precache-aaaaaaaa';
    expect(
      staleCaches([current, 'brainlift-precache-bbbbbbbb', 'brainlift-v2', 'notification-sync', 'brainlift-fonts-v1', 'someone-elses-cache'], current).sort(),
    ).toEqual(['brainlift-precache-bbbbbbbb', 'brainlift-v2', 'notification-sync']);
  });
});

describe('notification clicks', () => {
  it('opens the place the notification is about', () => {
    expect(notificationTarget({ type: 'quiz_completed' })).toBe('/quizzes');
    expect(notificationTarget({ type: 'study_reminder' })).toBe('/flashcards');
    expect(notificationTarget({ type: 'achievement_unlocked' })).toBe('/profile');
    expect(notificationTarget({ type: 'content_shared', navigation: { screen: 'QuizDetails', params: { quizId: 'q1' } } })).toBe('/quiz/q1/take');
    expect(notificationTarget({ type: 'content_shared', navigation: { screen: 'FlashcardDeck', params: { deckId: 'd1' } } })).toBe('/flashcards/d1/study');
    expect(notificationTarget({ type: 'content_shared', share_url: '/share/quiz/abc' })).toBe('/share/quiz/abc');
    expect(notificationTarget({ url: '/files' })).toBe('/files');
  });

  it('falls back to the app home', () => {
    expect(notificationTarget({})).toBe('/dashboard');
    expect(notificationTarget(null)).toBe('/dashboard');
    expect(notificationTarget(undefined, 'view')).toBe('/dashboard');
  });

  it('handles notification actions', () => {
    expect(notificationTarget({ type: 'quiz_completed' }, 'dismiss')).toBeNull();
    expect(notificationTarget({ type: 'quiz_completed' }, 'view')).toBe('/quizzes');
    expect(notificationTarget({ type: 'quiz_completed', actions: { retry: '/quiz/1/take' } }, 'retry')).toBe('/quiz/1/take');
    expect(notificationTarget({ type: 'quiz_completed' }, 'unknown')).toBe('/quizzes');
  });
});
