import { defineConfig, devices } from '@playwright/test';
import { stackConfig } from './e2e/support/stack.mjs';

// The app's service worker makes its own network requests. With this switch
// Playwright lets `context.route()` (and `setOffline()`) see them too; without
// it an "offline" reload is quietly answered from the real network by the
// worker and proves nothing. `goOffline()` in e2e/support/fixtures.ts relies on it.
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1';

const stack = stackConfig();

/**
 * End-to-end tests: real Chromium against the real server, a real PostgreSQL
 * and a production build of the web app. `e2e/support/stack.mjs` starts and
 * stops all of it; `e2e/README.md` says how to run things.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  outputDir: './test-results',
  globalSetup: './e2e/support/global-setup.ts',
  globalTeardown: './e2e/support/global-teardown.ts',

  fullyParallel: true,
  // One server and one database serve every worker; four browsers keep a run
  // fast without starving them (or the other work on a developer's machine).
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 4,
  // A test that only passes on a second try is a bug to fix, not to hide.
  retries: 0,
  forbidOnly: !!process.env.CI,

  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],

  use: {
    baseURL: stack.webUrl,
    serviceWorkers: 'allow',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          // Nothing outside this machine is ever contacted (fonts, analytics,
          // store links): every other host name fails to resolve at once.
          args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
        },
      },
    },
  ],
});
