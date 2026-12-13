# End-to-end tests

Real Chromium against the real server, a real PostgreSQL and a production build
of the web app. Nothing is mocked and nothing outside this machine is contacted.

## Run

```bash
cd web
npx playwright test                    # everything (starts and stops the stack itself)
npx playwright test smoke.sync         # one spec
npx playwright test -g "deep link"     # tests by name
E2E_SKIP_BUILD=1 npx playwright test   # reuse the last web build (only when web/src did not change)
```

`npm run test:e2e` does the same; from the repository root too.

A run starts an embedded PostgreSQL with a fresh migrated database, the server
(`node server.js`, its own environment — `server/.env` is never used) and
`vite preview` on a fresh build, and stops them at the end.

| Variable | Meaning |
| --- | --- |
| `E2E_PORT_BASE` | API on this port, web app on the next one. Default `4610`. Use another base to run a second stack at the same time. |
| `E2E_SKIP_BUILD=1` | Reuse `.e2e/dist-<web port>` instead of building. |
| `E2E_WORKERS` | Parallel browsers. Default 4. |
| `TEST_DATABASE_URL` | Use this PostgreSQL server (a new database is created in it) instead of the embedded one. |

## What is covered

| Files | Covers |
| --- | --- |
| `smoke.*.spec.ts` | Sign-up, sign-in and sign-out, a first sync, the installed app shell offline, every main page opening without an error. |
| `offline.study.spec.ts` | Flashcards and quizzes studied, created and edited with no connection and on a dead connection; saved review schedules; what is switched off while offline. |
| `recovery.crash.spec.ts` | The same place after a reload, a closed tab, a crashed tab or a trip to another page: question and picked option, card and side, half-typed forms, filters, the Tutor draft. |
| `offline.uploads.spec.ts` | Files chosen offline wait and upload by themselves; a dropped upload is retried once; a refused file is shown; the queue belongs to its student. |
| `sync.multidevice.spec.ts` | Two and three devices whose edits do not collide: merged without asking. |
| `sync.conflicts.spec.ts` | Edits that collide: "N to review" inside Flashcards or Quizzes only, the comparison, each way of choosing, history and restore. |
| `signout.safety.spec.ts` | Unsent work survives sign-out and sign-in (password, Google, Apple); the next student on the browser sees and sends none of it. |
| `edit.flashcards.spec.ts`, `edit.quizzes.spec.ts` | Add, remove, reorder, shuffle, undo and redo, step by step and at speed, across reloads, crashes, offline and a second device. |
| `layout.responsive.spec.ts` | Deck and quiz cards from 320 to 1600 px, editors and creation pages, the dashboard's progress section, icon sizes and text contrast, light and dark. |
| `ui.dropdowns.spec.ts` | Every dropdown is drawn as one and saves what is chosen. |
| `settings.spec.ts` | Settings and its sections, "Add web-app shortcut", blocked users, the name "Tutor". |
| `tutor.spec.ts` | Chat history as a menu below 768 px of section width and a side panel above; another student's conversation cannot be opened. |
| `auth.oauth.spec.ts`, `auth.security.spec.ts` | Google and Apple through the local stand-in; sign-up cannot make an admin; sign-out and password change; sign-in limits; password reset; no test endpoints. |
| `notes.generate.spec.ts` | Pasted notes and uploaded files to flashcards and quizzes (the AI's answer is stubbed; the server's own checks are real). |

The longer specs set their own timeouts. On a machine that is busy with other
work, give the run fewer browsers (`E2E_WORKERS=2`).

## Keep the stack up while writing tests

```bash
npm run test:e2e:stack                 # start; prints the URLs; Ctrl+C stops it
node e2e/support/stack.mjs status
node e2e/support/stack.mjs stop
```

While it is up, `npx playwright test` uses it instead of starting its own, so a
run takes seconds. It serves the build it started with: after changing
`web/src` or the server, stop it and start it again.

## Where things are

- `.e2e/logs/server-<base>.log`, `preview-<base>.log`, `build-<base>.log` — output of the stack. Each start begins a new file; the one before is kept as `*.prev.log`.
- `test-results/` — screenshot (and trace, when retried) of each failed test.
- `playwright-report/` — `npx playwright show-report`.
- `.e2e/state-<base>.json` — what is running (process ids, database URL).

## Writing a spec

Import everything from `./support/fixtures`:

```ts
import { test, expect, waitForSynced } from './support/fixtures';

test('…', async ({ signedInPage: page, user, api }) => {
  const deck = await api(user).seedDeck({ name: 'Verbs' });
  await page.goto('/flashcards');
  await expect(page.locator(`[data-deck-id="${deck.id}"]`)).toBeVisible();
});
```

Fixtures (test arguments):

| Fixture | What it gives |
| --- | --- |
| `createUser(options?)` | A new student through the real sign-up endpoint: `{ id, email, password, name, token, user, tier }`. Subscriber (`premium`) by default; `{ tier: 'free' }` gets the paywall, `{ studentType: null }` an account with no study level. |
| `user` | One such subscriber for the test. |
| `signedInPage` | The test's page, signed in as `user`, on `/dashboard`, first sync done. |
| `signInAs(pageOrContext, user, { route?, waitUntil? })` | Signs a page in the way a real sign-in leaves it (cookie + stored session), without the form. |
| `newDevice(user, options?)` | A second device of the user: own browser context, storage and session. `{ context, page, token }`. |
| `api(user)` | The server as that user: `get/post/put/delete`, `push(ops)`, `pull()`, `seedDeck()`, `seedQuiz()`, `decks()`, `quizzes()`. |
| `db` | `query(sql, params)` / `one(sql, params)` on the stack's database. |
| `setTier(user, tier)` | Changes the subscription, as a purchase in the mobile app does. |
| `guard` | Automatic. Fails the test on an uncaught page error, a console error, a crashed page or the text "An error occurred". Expected ones: `guard.allow('text' or /regexp/)`, `guard.allowErrorText()`. |
| `stack` | `{ webUrl, apiUrl, apiBase, databaseUrl, storageDir }`. |

Helpers (imports):

| Helper | What it does |
| --- | --- |
| `waitForSynced(page)` | Until everything is on the server: a sync has completed, nothing is left to send, the header says "saved". |
| `waitForServiceWorker(page)` | Until the service worker controls the page (it can then reload offline). |
| `goOffline(context)` / `goOnline(context)` | The device loses / regains its connection, service worker included. |
| `deadNetwork(context, { mode })` | The browser thinks it is online but the API never answers (`'hang'`, default) or fails (`'fail'`). Returns `{ blocked, restore() }`. |
| `returnToTab(page)` | The student looks at the tab again; the app syncs at once. |
| `crashAndReopen(page)` | Kills the tab with no warning and opens the same address again. Returns the new page. |
| `waitForDraft(page, key, accept?)` / `readDraft(page, key)` | A draft as stored on the device. |
| `readLocalStore(page, store)` | A store of the on-device database (`outbox`, `entities`, `drafts`, `conflicts`, `uploads`, `meta`, …). |

Rules that keep the suite reliable:

- Wait for a condition (`expect(...)`, `waitForSynced`, `expect.poll`), never for time. `page.waitForFunction` does not wait for an `async` function — use `expect.poll(() => page.evaluate(...))`.
- Every test makes its own user; tests run in parallel against one server and one database and must not depend on each other.
- The app syncs by itself about 0.3 s after a change, when the connection returns, when the tab becomes visible again and every 30 s. A second device that is already open sees another device's change on the next of those — use `returnToTab(page)` or a navigation instead of waiting for the timer.
- Accounts use `@example.com` addresses only (`createUser` refuses anything else).
- Browser contexts made with `browser.newContext()` are not watched by the guard; use `newDevice` or `guard.watch(context)`.
