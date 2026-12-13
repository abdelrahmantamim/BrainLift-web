import type { Request } from '@playwright/test';
import { test, expect, goOffline, goOnline, waitForServiceWorker, waitForSynced } from './support/fixtures';

test.describe('installed-app behaviour: service worker, offline start, manifest', () => {
  test('the service worker takes control and the app opens with no connection', async ({ page, context, user, api, signInAs, stack }) => {
    const deck = await api(user).seedDeck({ name: 'Offline deck' });
    const quiz = await api(user).seedQuiz({ title: 'Offline quiz' });

    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.locator(`[data-deck-id="${deck.id}"]`)).toBeVisible();

    await waitForServiceWorker(page);
    const worker = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return { script: registration?.active?.scriptURL, scope: registration?.scope, state: registration?.active?.state };
    });
    expect(worker).toEqual({ script: `${stack.webUrl}/sw.js`, scope: `${stack.webUrl}/`, state: 'activated' });

    // Nothing of the API is ever put in a cache: offline data is the local database's job.
    const cached = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) urls.push(request.url);
      }
      return urls;
    });
    expect(cached).toContain(`${stack.webUrl}/index.html`);
    expect(cached.filter((url) => url.startsWith(stack.apiUrl) || new URL(url).pathname.startsWith('/api'))).toEqual([]);

    await goOffline(context);

    // The worker itself has no network either; each page load below is answered from its cache.
    const refusedByNetwork: string[] = [];
    const onFailed = (request: Request) => {
      if (request.serviceWorker() && request.failure()?.errorText.includes('ERR_INTERNET_DISCONNECTED')) refusedByNetwork.push(request.url());
    };
    context.on('requestfailed', onFailed);

    const pages = [
      { route: '/dashboard', marker: page.getByTestId('dashboard-page') },
      { route: '/flashcards', marker: page.locator(`[data-testid="deck-card"][data-deck-id="${deck.id}"]`) },
      { route: '/quizzes', marker: page.locator(`[data-testid="quiz-card"][data-quiz-id="${quiz.id}"]`) },
    ];
    for (const { route, marker } of pages) {
      const response = await page.goto(route);
      expect(response?.status(), `${route} offline`).toBe(200);
      expect(response?.fromServiceWorker(), `${route} is answered by the service worker`).toBe(true);
      await expect(marker, `${route} shows its content offline`).toBeVisible();
      await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
      await expect
        .poll(() => refusedByNetwork, { message: `the worker tried the network for ${route} and it was down` })
        .toContain(`${stack.webUrl}${route}`);
    }

    // A reload (not just a navigation) works the same way.
    await page.reload();
    await expect(pages[2].marker).toBeVisible();

    // API requests still go to the network — and fail — rather than being answered from a cache.
    const attempts = await page.evaluate(
      async (urls) =>
        Promise.all(
          urls.map((url) =>
            fetch(url).then(
              (response) => `answered ${response.status}`,
              () => 'failed',
            ),
          ),
        ),
      [`${stack.apiBase}/feature-flags`, `${stack.apiBase}/sync/pull?cursor=0`, `${stack.webUrl}/api/feature-flags`],
    );
    expect(attempts).toEqual(['failed', 'failed', 'failed']);

    context.off('requestfailed', onFailed);
    await goOnline(context);
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');
  });

  test('the manifest and its icons load', async ({ page, request }) => {
    await page.goto('/auth/login');
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.json');

    const response = await request.get('/manifest.json');
    expect(response.status()).toBe(200);
    const manifest = (await response.json()) as {
      name: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
      shortcuts: Array<{ url: string; icons: Array<{ src: string }> }>;
    };
    expect(manifest).toMatchObject({ name: 'BrainLift', start_url: '/dashboard', scope: '/', display: 'standalone' });

    const sizes = manifest.icons.filter((icon) => icon.purpose === 'any').map((icon) => icon.sizes);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);

    const images = new Set([
      ...manifest.icons.map((icon) => icon.src),
      ...manifest.shortcuts.flatMap((shortcut) => shortcut.icons.map((icon) => icon.src)),
      '/apple-touch-icon.png',
    ]);
    const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const src of images) {
      const image = await request.get(src);
      expect(image.status(), src).toBe(200);
      expect(image.headers()['content-type'], src).toContain('image/png');
      expect((await image.body()).subarray(0, 8).equals(PNG_SIGNATURE), `${src} is a PNG file`).toBe(true);
    }
    expect((await request.get('/favicon.ico')).status()).toBe(200);
  });
});
