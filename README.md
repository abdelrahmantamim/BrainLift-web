# BrainLift

A study app where students keep their files and notes in one place and turn them into quizzes and flashcards. It works offline, installs as a web app, and keeps several devices in step without losing work.

## What is in this repository

| Folder | What it is |
|---|---|
| `web/` | The student web app: React, Vite, TypeScript. Offline-first, installable (PWA). |
| `server/` | The API: Node.js, Express, PostgreSQL, Better Auth. |
| `admin-dashboard/` | The admin dashboard: Next.js. Talks only to the API. |
| `shared/` | Types shared between the apps. |
| `python-parser/`, `unified-parser/` | Optional document-parsing services. |
| `docs/` | How offline sync works; how the database, sign-in and file storage are set up. |

## Requirements

- Node.js 20 or newer
- PostgreSQL 14 or newer, hosted anywhere (the tests bring their own)

## Quick start

```bash
# 1. Install
npm run install:all
(cd admin-dashboard && npm install)

# 2. Configure: each app has its own .env.example
cp server/.env.example server/.env        # set DATABASE_URL and BETTER_AUTH_SECRET
cp web/.env.example web/.env              # set VITE_API_URL=http://localhost:<PORT>/api

# 3. Create or upgrade the database schema
npm run db:migrate

# 4. Run the API and the web app
npm run dev
```

The API needs only `DATABASE_URL` and `BETTER_AUTH_SECRET` to start. AI generation and the Tutor need an AI key; Google and Apple sign-in need their client ids; uploaded files go to local disk or any S3-compatible store. All of it is described in [docs/DATABASE_AND_AUTH.md](docs/DATABASE_AND_AUTH.md).

To try Google and Apple sign-in on localhost without real credentials, set `OAUTH_STANDIN=true` in `server/.env`. The buttons then lead to a clearly labelled local stand-in page.

### Upgrading an existing installation

```bash
npm run db:rehearse   # shows exactly what the upgrade would do; changes nothing
npm run db:migrate    # applies it
```

Then check who is an administrator:

```sql
SELECT email FROM "user" WHERE role = 'admin';
```

Grant or remove the role with `npm run admin:grant -- <email>` / `npm run admin:revoke -- <email>` in `server/`.

## Tests

| Command (from the repository root) | What it runs |
|---|---|
| `npm run test:web` | Web unit tests, including 1,000 random multi-device sync histories against the server's merge rules. |
| `npm run test:server` | Server unit tests, including the sync merge core and its random-history simulator. |
| `npm run test:server:integration` | Server tests against a real PostgreSQL that the suite downloads and starts itself (set `TEST_DATABASE_URL` to use your own). |
| `npm run test:e2e` | Browser tests (Playwright, Chromium) against the real server, a real PostgreSQL and a production build of the web app. |
| `npm run lint` | ESLint for web and server. |

The admin dashboard has its own checks: `npm run type-check`, `npm run lint`, `npm test` and `npm run build` in `admin-dashboard/`.

## Documentation

- [docs/OFFLINE_SYNC.md](docs/OFFLINE_SYNC.md): offline study, background sync, how edits from several devices are merged, when a "to review" notice appears, and every edge case.
- [docs/DATABASE_AND_AUTH.md](docs/DATABASE_AND_AUTH.md): database setup and migrations, the single user id, sign-in (passwords, Google, Apple, administrators), rate limits, file storage, and what was removed.
- [web/e2e/README.md](web/e2e/README.md): running and writing the browser tests.

## License

MIT. See [LICENSE](LICENSE).
