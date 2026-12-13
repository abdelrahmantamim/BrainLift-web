# Database, sign-in and file storage

BrainLift's server runs on any PostgreSQL (14 or newer) reachable through
`DATABASE_URL`. It does not use a hosted database SDK, row-level security or
provider-specific roles. This document covers the schema migrations, the
single user id, sign-in configuration and where uploaded files are kept.

<!-- section: migrations -->

## Database and schema migrations

### Pointing the server at a database

The server needs one setting: `DATABASE_URL`, a PostgreSQL connection string.

```bash
DATABASE_URL=postgresql://brainlift:password@db.example.com:5432/brainlift
DATABASE_SSL=require   # disable | require | verify-full
```

`DATABASE_SSL` is optional. Left unset, the server follows `sslmode=` in the
URL and otherwise connects without TLS, which is right for a database on the
same machine. `require` encrypts without checking the certificate;
`verify-full` also checks it.

Three more settings tune the connection pool; the defaults suit most hosts.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_POOL_MAX` | `20` | Most connections the server opens. |
| `DATABASE_CONNECT_TIMEOUT_MS` | `5000` | How long a request waits for a connection before it is answered 503 "try again". |
| `DATABASE_POOL_IDLE_TIMEOUT_MS` | `30000` | How long an unused connection is kept open. `0` keeps them for good, for a host where opening a connection is slow. |

Requirements on the database:

- PostgreSQL 14 or newer. No extensions are needed.
- The user in `DATABASE_URL` owns the `public` schema of that database (or may
  create tables and functions in it). The migrations and the running server
  use the same user.

The server does not apply migrations when it starts. Apply them with the
commands below, from `server/` (or from the repository root, where
`npm run db:migrate` and `npm run db:rehearse` forward to the server).

### How migrations work

The schema is the set of `.sql` files in `server/db/migrations/`, applied in
file-name order:

| File | Contents |
|---|---|
| `0001_baseline.sql` | Every table, index, foreign key and SQL function the server uses. Safe on an empty database and on one restored from the previous host. |
| `0002_unified_user_ids.sql` | Gives every user one id (see "One id per user" below) and turns the old `admin_users` table into a role. |
| `0003` and later | Additions for sync, sign-in security, study features and file storage. |

`npm run db:migrate` applies each file that is not yet recorded in the
`schema_migrations` table, each in its own transaction, and records it. If a
file fails, nothing of that file is kept, the files before it stay applied,
and the command exits with code 1. Running the command again applies only
what is still missing; when nothing is missing it prints "Up to date" and
changes nothing.

Decisions a migration had to make about existing data are written to the
`migration_notes` table (`kind`, `detail`, `created_at`). On a new database
the table stays empty.

| Command | Purpose |
|---|---|
| `npm run db:migrate` | Apply pending migrations. |
| `npm run db:migrate -- --status` | List applied and pending files without applying anything. |
| `npm run db:rehearse` | Show what the pending migrations would do, without changing the database. |
| `npm run db:rehearse -- --json` | The same report as JSON. |

All of them accept `-- --url <connection string>` to work on a database other
than the one in `DATABASE_URL`. Exit codes: 0 success, 1 a migration failed
(or, for the rehearsal, would fail), 2 the database could not be reached.

### First-time setup

1. Create an empty database and a user that owns it:

   ```sql
   CREATE ROLE brainlift LOGIN PASSWORD 'choose-a-password';
   CREATE DATABASE brainlift OWNER brainlift;
   ```

2. Put its connection string in `server/.env` as `DATABASE_URL`.
3. Run `npm run db:migrate` in `server/`. It prints each file as it applies it.
4. Start the server and sign up. To make that account an administrator, run
   `npm run admin:grant -- you@example.com` (see "Administrators" below).

### Upgrading an existing installation

Use this procedure for a database that was created before these migrations
existed, including one that still lives on, or was exported from, the
previous hosted provider. Stop the server (or put it in maintenance) for
steps 3 to 5 so that nothing is written in between.

1. **Back up.** Take a full backup you know how to restore, for example
   `pg_dump --format=custom --file=before-upgrade.dump "$DATABASE_URL"`.
   The backup is the way back; see "Going back" below.

2. **Rehearse.** Run `npm run db:rehearse`. It applies every pending
   migration inside one transaction, inspects the result and rolls the
   transaction back. Nothing is committed, not even the `schema_migrations`
   table. While it runs it holds the same table locks as the real upgrade, so
   on a busy production database rehearse against a restored copy of the
   backup (`npm run db:rehearse -- --url <copy>`) or at a quiet time.

3. **Read the report.** It ends with one of three verdicts:

   - `WOULD SUCCEED` (exit code 0): the upgrade applies cleanly.
   - `WOULD FAIL` (exit code 1): the report names the failing file and the
     database error. Fix the cause and rehearse again. Nothing was changed.
   - `UP TO DATE` (exit code 0): there is nothing to apply.

   Before that line the report lists:

   - the pending files;
   - the row count of every table before and after. Tables that differ are
     listed one per line, the others on the "unchanged" line. Study tables
     (quizzes, flashcards, files, chat and so on) must be on the unchanged
     line;
   - how many users get a new id and how many already have their final id;
   - how many sessions stay signed in as the same person, how many are
     removed because their user does not exist, and how many are ended
     because the account switches to its admin-dashboard password (next two
     items). "Would be lost" must not appear; if it does the rehearsal
     reports failure;
   - the e-mail addresses that will hold `role = 'admin'` afterwards. **Check
     this list**: make sure each address belongs to a person who should be an
     administrator;
   - under "Admin accounts that switch to their admin-dashboard password",
     every user account that is listed in the old `admin_users` table under
     an e-mail address nobody ever confirmed. Such an account becomes an
     administrator, its previous password stops working, it accepts the
     admin-dashboard password instead, and it is signed out once. Tell these
     people before you migrate. "The old admin table" below explains why. If
     the line says the account "also signs in with" a provider such as Google
     or Apple, that way in is not closed; check that it belongs to the
     administrator, or revoke the role after the upgrade;
   - every note the upgrade would write to `migration_notes`, with the detail
     of each decision (which accounts were given a new id and why, which
     profiles were created, and so on);
   - rows whose owner has no sign-in account. They are kept as they are.

4. **Migrate.** Run `npm run db:migrate`. It prints the files it applied and
   a count of the notes it recorded per kind.

5. **Verify** with the queries below, then start the new server. Users stay
   signed in, except the administrator accounts the rehearsal listed as
   switching to their admin-dashboard password. Run
   `SELECT email FROM "user" WHERE role='admin';` and compare the result with
   the people you expect, whatever the rehearsal said.

#### Bringing a dump from the previous host onto plain PostgreSQL

Only the `public` schema is needed. Export it without ownership and grants,
because the provider's roles do not exist elsewhere:

```bash
pg_dump --schema=public --no-owner --no-privileges --format=custom \
        --file=brainlift.dump "<connection string of the old database>"
```

The old schema refers to the provider's `auth` schema in a few places (column
defaults such as `auth.uid()`, row-level-security policies, foreign keys to
`auth.users`). A table whose default calls a function that does not exist
cannot be created, so create stand-ins in the new database before restoring:

```sql
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid()  RETURNS uuid  LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
CREATE FUNCTION auth.role() RETURNS text  LANGUAGE sql STABLE AS 'SELECT NULL::text';
CREATE FUNCTION auth.jwt()  RETURNS jsonb LANGUAGE sql STABLE AS 'SELECT NULL::jsonb';
```

Then restore and upgrade:

```bash
pg_restore --no-owner --no-privileges --dbname="$DATABASE_URL" brainlift.dump
npm run db:rehearse
npm run db:migrate
```

`pg_restore` reports errors for statements that name things the new server
does not have: policies granted to the provider's roles, foreign keys to
`auth.users`, the provider's extensions. Those can be ignored; errors about a
table or its data cannot. `0001_baseline.sql` then removes what is left of the
provider: it drops every row-level-security policy and turns row-level
security off, drops foreign keys into the `auth` schema and column defaults
that call it, and revokes the access of the provider's `anon` and
`authenticated` roles if they exist. Each removal of a foreign key or default
is recorded in `migration_notes`. When the upgrade is done and verified, the
stand-in schema is no longer referenced and can go: `DROP SCHEMA auth CASCADE;`.

The dump/restore commands are standard PostgreSQL usage and are not exercised
by the test suite; the migration of a database in that state is
(`server/test/integration/migrationUpgrade.itest.js`).

### Verifying an upgrade

```sql
-- every migration file is recorded
SELECT name, applied_at FROM schema_migrations ORDER BY name;

-- the administrators
SELECT email FROM "user" WHERE role='admin';

-- every user has a profile (expect 0)
SELECT count(*) FROM "user" u WHERE NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = u.uid);

-- every session and sign-in method belongs to a user (expect 0 and 0)
SELECT count(*) FROM session s WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = s."userId");
SELECT count(*) FROM account a WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = a."userId");

-- what the upgrade decided, by kind and in full
SELECT kind, count(*) FROM migration_notes GROUP BY kind ORDER BY kind;
SELECT kind, detail FROM migration_notes ORDER BY created_at;

-- which old sign-in id became which id
SELECT old_id, new_id, how, email FROM legacy_user_ids ORDER BY email;

-- foreign keys left unvalidated because existing rows have no owner
SELECT conrelid::regclass AS "table", conname FROM pg_constraint WHERE contype = 'f' AND NOT convalidated;
```

An unvalidated foreign key is still enforced for every row written from now
on; it only means that some existing rows point at an owner that does not
exist. The `rows_without_user` and `profiles_without_user` notes say which
tables and how many rows. The upgrade never deletes such rows.

`npm run db:migrate -- --status` and a second `npm run db:rehearse` should
both report that there is nothing left to apply.

### Administrators

An administrator is a user whose `role` is `admin`. There is no separate
admin account or admin password: an administrator signs in like any other
user. The role cannot be set through sign-up or a profile update, only in the
database:

```bash
npm run admin:grant -- person@example.com     # make an existing user an admin
npm run admin:revoke -- person@example.com    # make them an ordinary user again
```

Both print the resulting list of administrators, which is the result of
`SELECT email FROM "user" WHERE role='admin'`. The person must have signed up
first; the command exits with code 1 if no user has that address. The address
is matched without regard to letter case; if two accounts differ only in
letter case, use the exact spelling of one. The change takes effect on the
person's next request and signs nobody out.

### Going back

Each migration file is one transaction, so a failed upgrade leaves the
database as it was before the failing file; the files before it stay applied.
Fix the cause and run `npm run db:migrate` again to continue.

There is no reverse migration. After `0002_unified_user_ids.sql` has been
applied, the previous version of the server no longer works with the database
(it reads `auth_id_mapping` and `users`, which have been renamed, and expects
the old ids). To go back to it, restore the backup from step 1.

The upgrade keeps the old tables under new names so that nothing is lost and
any decision can be traced:

| Table | What it holds |
|---|---|
| `legacy_user_ids` | One row per user whose id changed: old sign-in id, new id, the rule that decided it, e-mail address. |
| `legacy_auth_id_mapping` | The former `auth_id_mapping`, unchanged. |
| `legacy_users` | The former `users` table, unchanged. |
| `legacy_admin_users` | The former `admin_users` table, unchanged, including its password hashes. |

Nothing reads these tables. Deleting an account removes that person's rows
from the first three. Once the upgrade has been verified and the backup
retention you need has passed, they can be dropped; `legacy_admin_users`
holds password hashes and is worth dropping first:

```sql
DROP TABLE legacy_admin_users, legacy_auth_id_mapping, legacy_users;
```

<!-- section: user-ids -->

## One id per user

### What "one canonical id" means

Every user is identified by a single UUID, everywhere:

- `"user".id` holds it as text (the column type the sign-in library uses), in
  the lower-case hyphenated form;
- `"user".uid` is the same value as a `uuid`, generated from `id`. A value
  that is not a UUID cannot be stored in `"user".id`;
- `profiles.id` is that UUID, with a foreign key to `"user"(uid)`. Deleting a
  user deletes the profile and, through the profile, the user's data;
- every `user_id` column in the study tables refers to `profiles(id)`;
- `session."userId"` and `account."userId"` hold the same id;
- in the server, `req.userId` is that id for every request.

New accounts get a random UUID when they are created.

Earlier versions kept two ids per user: the sign-in id in `"user".id` (a
random string for e-mail sign-ups, a UUID for Apple and Google sign-ups) and
the UUID the study data was stored under, linked through the
`auth_id_mapping` table and, for older accounts, matched by e-mail address
against a separate `users` table. `0002_unified_user_ids.sql` removes that
indirection. On a new database it has nothing to convert and only adds the
`uid` column and the constraints.

### How the id of an existing user is chosen

The canonical id is the UUID the user's data is already stored under, so no
study row has to change. For each user, in order of account creation, the
first rule that applies decides:

1. **The id mapping.** If `auth_id_mapping` has a row for the sign-in id, the
   mapped UUID is the id. If two accounts are mapped to the same UUID, the
   older account keeps it and its data; the newer account gets a new UUID and
   an empty profile (note `user_id_conflict`).
2. **Own id.** If the sign-in id is already a UUID and a profile or old
   `users` row exists under it, it stays.
3. **E-mail address.** Otherwise, if a profile or old `users` row with the
   same e-mail address exists that no account has claimed, the account takes
   that UUID and thereby the data stored under it (note
   `user_adopted_by_email`). Exact matches are assigned before matches that
   differ only in letter case. This is what the previous server did on such a
   user's next request.
4. **New id.** Otherwise the sign-in id is kept if it is a UUID, and a new
   UUID is generated if it is not (note `user_id_minted`).

Two accounts whose e-mail addresses differ only in letter case remain two
users (note `duplicate_email_letter_case`). If several profiles carry the same
e-mail address, each stays where it is; the one a user was assigned is theirs
and the others have no sign-in account (note `duplicate_profile_email`).

A user whose canonical id has no profile gets an empty one (note
`profile_created`). This covers a mapping that pointed at a profile that does
not exist.

### What the migration does to each table

| Table | Change |
|---|---|
| `"user"` | `id` rewritten to the canonical UUID. Column `uid` added, with a unique index. Constraints added: `id` must be a canonical UUID, `role` must be `admin` or `user`. A `role` that is empty or has any other value becomes `user` (note `role_normalised`). |
| `session` | `"userId"` rewritten. Token, expiry and every other column are untouched. Sessions whose user row does not exist are deleted (note `orphaned_sessions_deleted`). |
| `account` | `"userId"` rewritten, and `"accountId"` where it held the user's own id (password sign-in). Password hashes are untouched. Rows whose user does not exist are deleted (note `orphaned_accounts_deleted`). |
| `verification` | `value` rewritten where it holds a user id, so that a password reset in progress still finds its user. |
| `profiles` | Missing profiles created. Foreign key `profiles.id` → `"user"(uid)` with `ON DELETE CASCADE` added; a foreign key to the old `users` table is removed. |
| Quizzes, flashcards, files, chat, XP and the other study tables | Rows are not modified; they are already stored under the canonical UUID. A foreign key that referenced `users(id)` now references `profiles(id)` (note `foreign_key_repointed`). |
| Push tokens, notification settings and other tables that reference `profiles` | Rows that were stored under a UUID sign-in id which was mapped to a different UUID are moved to the canonical id (note `rows_moved_to_canonical_id`). |
| Any other text column named like a user id | Rewritten where it holds an old sign-in id (note `user_id_column_rewritten`). |
| `auth_id_mapping`, `users`, `admin_users` | Renamed to `legacy_auth_id_mapping`, `legacy_users`, `legacy_admin_users`. Contents unchanged. |
| `legacy_user_ids` (new) | Old id, new id and deciding rule for every user whose id changed. |
| `migration_notes` | One row per decision listed on this page, plus `user_ids_unified` with the totals. |

The only rows the migration deletes are sessions and sign-in methods that
belong to no user (nobody could use them), and the sessions of an account
that is handed over to an administrator (see "The old admin table" below).
Study data is never deleted. Rows
whose owner has no sign-in account, or no profile at all, are kept and
counted per table in the `rows_without_user` note; profiles without a user
are counted in `profiles_without_user`. Foreign keys over such rows are left
unvalidated instead of failing the upgrade.

All of this happens in one transaction. If any step fails, the database is
as it was before the file started.

### Why everyone stays signed in

A session is identified by its token. On each request the server looks the
token up in `session` and then loads the user named by that row's `"userId"`.
The migration changes `"user".id` and `session."userId"` to the same new
value in the same transaction and does not touch the token, so the token a
browser or phone already holds still leads to the same person. The rehearsal
checks exactly this for every session and reports the count. The one
exception is deliberate and described next: an account that switches to its
admin-dashboard password is signed out.

### The old admin table

`admin_users` held separate administrator accounts with their own passwords.
The migration turns each **active** entry into the `admin` role:

An entry is matched to a user account by e-mail address, compared without
regard to letter case. Sign-up does not confirm addresses, so anybody could
have registered a user account under an administrator's address. A matching
address alone therefore proves nothing; the only proof of being that
administrator is the password of the old admin dashboard. The migration
applies this rule:

- **The matching user account has a verified address** (`"emailVerified"` is
  true, for example because the person signed up through Google or Apple).
  The account gets `role = 'admin'`. Nothing else changes: it keeps its own
  password or provider and stays signed in (note `admin_role_granted`).
- **The matching user account has an unverified address.** The account gets
  `role = 'admin'`, and in the same step
  - its password is replaced by the administrator's password from
    `admin_users` (the stored hash is copied; if the account had no password
    sign-in method, one is added),
  - all of its sessions are deleted, so every browser and phone signed in to
    it is signed out once.

  From then on the account opens with the admin-dashboard password and the
  password chosen at sign-up no longer works. The administrator signs in
  with their e-mail address and the admin-dashboard password and finds the
  account's study data as it was. Someone else who had registered the
  address is locked out. Each such account is written to `migration_notes`
  with kind `admin_password_replaced` (e-mail address, user id, number of
  sessions ended, other sign-in methods) and is listed by the rehearsal under
  its own heading.
- **No user account has that address.** One is created with the
  administrator's existing password hash as a password sign-in method, so the
  same password keeps working (note `admin_user_created`).
- Inactive entries are not carried over, and neither is an entry without a
  stored password whose matching account is unverified, because nothing
  proves whose account that is (note `admin_not_carried_over`).

When several user accounts have the address in different letter case, one
with a verified address is preferred, then the one spelled exactly like the
admin entry, then the oldest.

Two things the migration does not do, which you should check yourself:

- It does not remove other sign-in methods. If an unverified account that
  was handed over also has a Google or Apple sign-in, that sign-in still
  opens it. The note lists them under `other_sign_in_methods`.
- It cannot know whether the people in `admin_users` should still be
  administrators.

So after the upgrade, always run

```sql
SELECT email FROM "user" WHERE role='admin';
SELECT detail FROM migration_notes WHERE kind = 'admin_password_replaced';
```

and use `npm run admin:revoke -- person@example.com` for any account that
should not have the role.

This happens once. The table is then renamed to `legacy_admin_users`, and
applying the migration again does not read it, so a password changed later is
never replaced again. From then on administrators are managed with
`npm run admin:grant` and `npm run admin:revoke`.

<!-- section: sign-in -->

## Sign-in

People sign in with an e-mail address and password, or with Google or Apple.
Whichever way they come in, the result is the same thing: a **session**, one
row in the `session` table, identified by a random token.

### Sessions

- A client presents its token as `Authorization: Bearer <token>` or in the
  `better-auth.session_token` cookie (set by the server, `HttpOnly`). When
  both are present the header wins.
- Every request looks the token up in the database. There is no second kind
  of token and nothing is cached, so what the database says applies to the
  very next request.
- A session lasts 30 days. `POST /api/auth/refresh-token` (the same code also
  answers `POST /api/auth/session/extend-session`) pushes the expiry out
  another 30 days and returns the same token. It also accepts a session that
  expired less than 24 hours ago.
- **Signing out deletes the session row** (`POST /api/auth/sign-out`). From
  then on the token is rejected everywhere and cannot be renewed.
- Changing the password ends every other session of the account and keeps
  the one that made the change. Resetting a forgotten password ends all of
  them.

If the database cannot be reached, endpoints that need it answer
`503` with `Retry-After: 5` and

```json
{ "error": { "message": "The service is temporarily unavailable. Please try again.", "code": "SERVICE_UNAVAILABLE", "retryable": true } }
```

They never answer `401`, never clear the cookie and never report "no
session" in that situation, so an outage does not sign anybody out: the same
token works again as soon as the database is back. `GET /api/auth/get-session`
answers `200 null` only when the session really does not exist.

### Passwords

- Passwords are 8 to 128 characters and are hashed exactly as typed, with
  scrypt.
- Three hash formats exist in older databases and all of them still sign in:
  the current one, the `s2:` format written by an earlier change-password
  endpoint, and bcrypt (administrators carried over from the old admin
  table). Earlier versions also passed every request field through an HTML
  filter before hashing, which altered passwords containing `<`; those are
  recognised too. On the first successful sign-in the stored hash is replaced
  by one in the current format. Nobody has to reset a password because of the
  upgrade.
- E-mail addresses are **not confirmed** when an account is created with a
  password. See [Linking Google or Apple to an existing
  account](#linking-google-or-apple-to-an-existing-account) for what follows
  from that.
- The reset link in a "forgot password" e-mail always points to
  `WEB_APP_URL/auth/reset-password`. It works once.

### Administrators

An administrator is an ordinary account whose `"user".role` is `'admin'`.
There is no list of admin e-mail addresses and no separate admin password or
token.

```bash
cd server
npm run admin:grant -- person@example.com
npm run admin:revoke -- person@example.com
```

- The role is read from the database on every request. Granting or revoking
  it takes effect immediately, including for sessions that are already open.
- No request can set the role: sign-up and `PATCH /api/auth/update-user`
  refuse a body that contains `role` (or `emailVerified`, `id`, `metadata`
  and similar fields) with `400`, and no other endpoint writes it.
- Everything under `/api/admin` except `/api/admin/auth/*` requires an
  administrator, and so does changing a feature flag
  (`PUT`/`POST`/`DELETE /api/feature-flags`). Reading flags stays public.
- The admin dashboard signs in at `POST /api/admin/auth/login` and receives a
  normal session token (24 hours, renewed while the dashboard is in use
  through `POST /api/admin/auth/refresh`). `POST /api/admin/auth/logout`
  deletes it.

### Google and Apple sign-in on the web

The web app sends the browser to the API, the API sends it to the provider,
and the provider sends it back to the API:

1. `GET /api/oauth/web/google/start?next=/some/page` (or `/apple/start`).
2. The provider returns to `/api/oauth/web/google/callback` (Apple:
   `POST /api/oauth/web/apple/callback`). The server verifies the provider's
   signed identity token, finds or creates the account and starts a session.
3. The browser is redirected to
   `WEB_APP_URL/auth/callback#code=<one-time code>&next=<path>`. The code is
   valid for 60 seconds and works once. The session token never appears in a
   URL.
4. The web app posts the code to `POST /api/oauth/web/exchange` and receives
   `{ token, user, isNewUser }`.

If sign-in is refused, step 3 carries `#error=<reason>` instead (for example
`access_denied`, `email_not_verified`, `invalid_token`, `state_mismatch`).
`next` must be a path inside the web app; anything else is replaced by
`/dashboard`. A new Google or Apple account has no study level yet
(`student_type` is `null`) and the web app asks for it.

A provider is offered only when it is configured.
`GET /api/auth/providers` tells the web app which buttons to show.

#### Settings

| Variable | Meaning |
| --- | --- |
| `WEB_APP_URL` | Origin of the web app, e.g. `https://app.example.com`. Sign-in returns here and reset links point here. |
| `API_PUBLIC_URL` | Public origin of this API, e.g. `https://api.example.com`. Used to build the redirect URIs below, so it must match what is registered with the providers exactly. |
| `GOOGLE_WEB_CLIENT_ID` | Client ID of the Google "Web application" OAuth client. |
| `GOOGLE_CLIENT_SECRET` | That client's secret. Google sign-in on the web is offered only when both are set. |
| `APPLE_WEB_CLIENT_ID` | Identifier of the Apple **Services ID**. Apple sign-in on the web is offered only when it is set. |
| `BETTER_AUTH_SECRET` | Required in production. Also protects the short-lived cookie that ties a sign-in attempt to the browser that started it. |
| `OAUTH_HTTP_TIMEOUT_MS` | How long to wait for Google or Apple to answer (default 5000). |

#### Google Cloud Console

1. Open **APIs & Services → Credentials** in the project that owns the app
   and choose **Create credentials → OAuth client ID**, type **Web
   application**.
2. Under **Authorized redirect URIs** add exactly
   `<API_PUBLIC_URL>/api/oauth/web/google/callback`, for example
   `https://api.example.com/api/oauth/web/google/callback`. For local
   development add `http://localhost:<port>/api/oauth/web/google/callback`
   as well. **Authorized JavaScript origins** can stay empty.
3. On the **OAuth consent screen**, the scopes `openid`, `email` and
   `profile` are enough.
4. Put the client ID in `GOOGLE_WEB_CLIENT_ID` and the client secret in
   `GOOGLE_CLIENT_SECRET`.

#### Apple Developer

1. Under **Certificates, Identifiers & Profiles → Identifiers**, make sure
   the App ID of the mobile app has **Sign in with Apple** enabled.
2. Create a **Services ID** (this is the web client). Enable **Sign in with
   Apple** on it, choose the App ID from step 1 as the primary App ID, and
   under **Website URLs** enter the API's domain (for example
   `api.example.com`) and the return URL
   `<API_PUBLIC_URL>/api/oauth/web/apple/callback`. Apple requires `https`
   and a real domain, so Apple sign-in cannot be tried against `localhost`;
   use the stand-in described below for local work.
3. Put the Services ID's identifier (for example `com.example.brainlift.web`)
   in `APPLE_WEB_CLIENT_ID`.

No Apple private key is needed on the server: Apple posts the signed identity
token straight to the callback and the server verifies it with Apple's public
keys.

Apple sends its answer as a cross-site form post, and a browser only attaches
the sign-in cookie to that when the API is served over `https`. Behind a
reverse proxy this depends on `TRUST_PROXY` being right (see
[Rate limits](#rate-limits)).

#### What is checked

A Google or Apple identity token is accepted only if it is signed by the
provider's current keys, was issued by that provider, is addressed to one of
this app's client IDs, has not expired, carries the one-time value this
server generated for the attempt, and comes back to the same browser that
started the attempt. The provider's keys are fetched with a time limit and
cached for an hour. If Google or Apple cannot be reached the sign-in ends
with `503` and nothing is created; the person simply tries again.

The mobile apps post the identity token they get from the system sign-in
sheet to `POST /api/oauth/google/mobile` or `POST /api/oauth/apple/mobile`.
The same checks apply (against the mobile client IDs: `GOOGLE_CLIENT_ID`,
`EXPO_PUBLIC_GOOGLE_*_CLIENT_ID`, `APPLE_CLIENT_ID`), and the answer contains
a normal session token.

### Linking Google or Apple to an existing account

When someone signs in with Google or Apple, the server looks for, in order:
the account already linked to that Google or Apple identity; an account with
the same e-mail address (ignoring letter case), which then gets linked; and
otherwise creates a new account.

Because password sign-ups do not confirm the address, an account with a
password may have been created by someone who does not own that address. So
when a provider identity is linked to an account whose address was **never
verified**:

- the address is marked verified (the provider has just proven who owns it);
- the account's password is removed and **every existing session is ended**;
- a row is written to `security_events`
  (`event_type = 'oauth_link_password_removed'`);
- the exchange response carries `notice: "password_reset_required"`, and the
  web app tells the person that password sign-in was switched off and can be
  set up again with "Forgot password".

The account itself and all its study data stay. An account whose address was
already verified is linked without any of this. A provider identity whose
address the provider has **not** verified is refused
(`email_not_verified`); nothing is created or linked.

### Trying sign-in locally without Google or Apple

With `OAUTH_STANDIN=true` the server plays the provider itself: the Google
and Apple buttons lead to a page on the API, clearly labelled as a local
stand-in, where you type the e-mail address to sign in as (and can choose
"address not verified" to see that case). The rest — callback, token
verification, account linking, one-time code, exchange — is the real code
path, with tokens signed by a key generated when the server starts.

The stand-in refuses to run, and logs why, unless all of this holds:
`NODE_ENV` is not `production`; `WEB_APP_URL` is on `localhost`; the request
comes from the same machine, did not pass through a proxy, and is addressed
to `localhost`. Its tokens are not accepted by the real Google and Apple
paths. Never set `OAUTH_STANDIN` on a deployed server; in production it is
ignored.

### Rate limits

Many students often share one network address (a classroom, a whole school),
so limits are not simply "per address":

- **Sign-in** counts only *failed* attempts: 10 per 15 minutes for one
  account from one address, and 1000 per 15 minutes from one address across
  all accounts. Successful sign-ins are never counted, and a successful
  sign-in clears that account's failures. Forty students who each mistype
  their password a couple of times all get in; someone guessing one
  account's password is stopped after 10 tries.
- **Other credential endpoints** (reset tokens, one-time codes, changing a
  password) count failures only, 30 per 15 minutes, per signed-in user or
  per address.
- **Reset e-mails**: 5 per hour for one e-mail address from one network
  address. **New accounts**: 200 per hour per address.
- **General API traffic** is counted per session (600 requests per 15
  minutes). Signed-out requests from one address share a larger budget, and
  one address as a whole has a ceiling twenty times the per-session limit.
  **Uploads and AI generation** are counted per user, and only the uploads
  and generation requests themselves count.

A refused request gets `429`, a `Retry-After` header and

```json
{ "error": { "message": "…", "code": "RATE_LIMITED", "retryAfter": 120, "retryable": true } }
```

The numbers can be changed while the server runs from the admin dashboard
(Rate limits), which can also clear the counters of one e-mail address, user
or network address. Counters live in the server's memory and start from zero
when it restarts.

**`TRUST_PROXY`** tells the server how many reverse proxies are in front of
it, so that it sees each client's real address instead of the proxy's:

| Value | Use when |
| --- | --- |
| `1` (default) | One proxy or load balancer in front (most hosting platforms). |
| `2`, `3`, … | That many proxies in a row (for example a CDN in front of the platform's proxy). |
| `false` | Clients connect to the server directly. |
| an address list, e.g. `10.0.0.0/8` | Only those proxies are trusted. |

Too low, and every client appears to come from the proxy and shares one
address. Too high, and a client can pretend to be at any address by sending
its own `X-Forwarded-For` header.

<!-- section: file-storage -->

## File storage

When a user uploads a file the server keeps two things: the **original file**,
in a file store, and the **text extracted from it**, as rows in `file_chunks`.
Quizzes, flashcards and chat read the text; downloading a file and extracting
its text again read the original. `files.path` holds the original's storage
key, which looks like `<user id>/<timestamp>-<file name>`.

The file store is chosen with `STORAGE_DRIVER`. The code is in
`server/storage/index.js`.

| Driver | Where files go | Use it when |
|---|---|---|
| `local` (default) | A directory on the server's own disk, `STORAGE_LOCAL_DIR` | Development, or a single server with a persistent disk or mounted volume |
| `s3` | A bucket in any S3-compatible object store | Production on hosts with ephemeral disks, or more than one server instance |

### Variables

| Variable | Driver | Default | Meaning |
|---|---|---|---|
| `STORAGE_DRIVER` | – | `local` | `local` or `s3` |
| `STORAGE_LOCAL_DIR` | local | `./uploads-data` | Directory for the files, relative to the server's working directory unless absolute. Created on first use |
| `S3_BUCKET` | s3 | – (required) | Bucket name. The bucket must already exist |
| `S3_ACCESS_KEY_ID` | s3 | – (required) | Access key |
| `S3_SECRET_ACCESS_KEY` | s3 | – (required) | Secret key |
| `S3_ENDPOINT` | s3 | AWS | Full URL of the store, e.g. `https://<account>.r2.cloudflarestorage.com`. Leave unset for AWS S3 |
| `S3_REGION` | s3 | `auto` | Region the requests are signed for. AWS needs the bucket's real region; most other stores accept `auto` |
| `S3_FORCE_PATH_STYLE` | s3 | `true` if `S3_ENDPOINT` is set, else `false` | `true` addresses the bucket as `endpoint/bucket/key`, `false` as `bucket.endpoint/key` |

The key needs permission to put, get, head and delete objects in the bucket
(`s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, and `s3:ListBucket` for the
health check). The bucket should be private: files are only ever served through
`GET /api/files/:fileId/download`, to their owner.

The server refuses to start when the configuration cannot work, and says which
variable is the problem — for example `STORAGE_DRIVER=s3 needs S3_BUCKET to be
set`. `checkStorage()` (exported from `server/storage/index.js`) reports whether
the store is reachable, for health endpoints.

### Example configurations

AWS S3:

```
STORAGE_DRIVER=s3
S3_REGION=eu-central-1
S3_BUCKET=brainlift-files
S3_ACCESS_KEY_ID=AKIA...
S3_SECRET_ACCESS_KEY=...
```

Cloudflare R2 (create an R2 API token with "Object Read & Write" on the bucket):

```
STORAGE_DRIVER=s3
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=brainlift-files
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

MinIO (self-hosted, also handy for local testing of the `s3` driver):

```
STORAGE_DRIVER=s3
S3_ENDPOINT=http://localhost:9000
S3_REGION=us-east-1
S3_BUCKET=brainlift-files
S3_ACCESS_KEY_ID=minioadmin
S3_SECRET_ACCESS_KEY=minioadmin
S3_FORCE_PATH_STYLE=true
```

Other S3-compatible stores (Backblaze B2, Railway buckets, DigitalOcean Spaces,
…) work the same way: set `S3_ENDPOINT` to the URL the provider gives you, plus
the bucket and keys. If the provider only supports bucket-in-hostname
addressing, set `S3_FORCE_PATH_STYLE=false`.

### Hosts with ephemeral disks

Many platforms (Railway, Render, Fly.io, Heroku, most container hosts) give
each deployment a fresh disk. With `STORAGE_DRIVER=local` and the default
directory, every uploaded original would disappear on the next deploy or
restart, while its row in `files` stays behind. On such a host either

- use `STORAGE_DRIVER=s3`, or
- attach a persistent volume and point `STORAGE_LOCAL_DIR` at it (on Railway:
  add a volume to the service, mount it at e.g. `/data`, and set
  `STORAGE_LOCAL_DIR=/data/uploads`).

The local driver also only works with a single server instance, because
instances do not share a disk. The server logs a warning once at start-up when
it runs with `NODE_ENV=production` and `STORAGE_DRIVER=local` as a reminder to
check this.

If originals are lost anyway, nothing breaks: those files behave like files
uploaded under the old system (next section).

### When the store is unreachable

A store that cannot be reached is treated like a database that cannot be
reached: the request is answered with **503**, `Retry-After: 5` and
`{ "error": { "code": "SERVICE_UNAVAILABLE", "retryable": true, ... } }`. An
upload that fails this way leaves nothing behind (no row, no object), so the
client can send it again. Listing files and reading extracted text do not need
the store and keep working.

### Files uploaded under the old system

The previous system deleted a file's original as soon as its text had been
extracted. Those rows are kept as they are: `files.path` still names a key, but
there is no object behind it. Such files

- are listed as before, with `processingStatus: "completed"`;
- can be used for quizzes, flashcards and chat, which read the saved text;
- can be deleted (a missing object is not an error);
- cannot be downloaded or re-processed: both answer **404** with
  `error.code = "FILE_NOT_STORED"` and a message explaining that only the
  extracted text was kept. Uploading the file again gives a downloadable copy.

Files that were uploaded but whose text was never extracted, and files whose
"text" was a notice written by an older version instead of real content (for
example for presentations it could not read), are marked
`processingStatus: "failed"` by migration `0006_files_storage.sql`, which also
removes those notices from `file_chunks`.

If the old object store still holds originals you want to keep (the old system
kept the original when extraction failed), copy them into the new store under
the same keys — see below — and they become downloadable and re-processable.

### Moving files between drivers

A key is the same in both drivers: the local driver stores key `a/b.pdf` at
`<STORAGE_LOCAL_DIR>/a/b.pdf`, the s3 driver as object `a/b.pdf`. Moving is
therefore a plain copy with any S3 tool, with the server stopped (or uploads
paused) while it runs, followed by changing `STORAGE_DRIVER`.

Local directory to a bucket (AWS CLI; add `--endpoint-url <S3_ENDPOINT>` for
stores other than AWS):

```
aws s3 sync ./uploads-data s3://brainlift-files --exclude ".tmp/*"
```

Bucket to a local directory:

```
aws s3 sync s3://brainlift-files ./uploads-data
```

Bucket to bucket (for example from one provider to another) with rclone:

```
rclone sync old-remote:old-bucket new-remote:brainlift-files
```

`.tmp/` inside the local directory holds files that are still being written
and never needs copying. No database change is needed in any direction.

### What the files API guarantees

- **Upload** (`POST /api/files/upload`, multipart field `files`, optional
  `folderId`) stores the original, extracts its text and answers
  `{ message, files: [item], warnings? }`. Each item is
  `{ id, name, size, type, uploadedAt, folder_id, processingStatus, processingError }`;
  `GET /api/files/list` returns the same items.
- **No invented content.** A file nothing can be read from (a scan without
  text, a damaged document, a presentation when no converter is available) is
  still uploaded and listed, with `processingStatus: "failed"` and a
  human-readable `processingError`. `GET /api/files/:fileId/process` answers
  **422** `error.code = "FILE_TEXT_UNAVAILABLE"` for it, and the content
  extractor behind quiz and flashcard generation raises the same error, naming
  the file, instead of handing a prompt empty or made-up text.
  `POST /api/files/:fileId/reprocess` extracts the text again from the stored
  original.
- **Download** (`GET /api/files/:fileId/download`) returns the original bytes to
  the file's owner only, as an attachment (`Content-Disposition` with the file's
  name, `X-Content-Type-Options: nosniff`).
- **Idempotent upload.** Send an `Idempotency-Key` header (any unique string up
  to 200 characters, e.g. a UUID generated per upload attempt). Repeating the
  request with the same key — after a timeout, an automatic retry, a double
  click — returns the first response with `Idempotency-Replayed: true` and
  stores nothing. A repeat that arrives while the first is still running waits
  for it (after a minute of waiting it is told to retry: 503,
  `error.code = "UPLOAD_IN_PROGRESS"`). A request that failed does not use the
  key up. Keys are per user and are remembered for 24 hours.
- Every route only reads and changes files of the signed-in user; anything else
  is `404 FILE_NOT_FOUND`.

The drivers are covered by `server/test/storage.local.test.js` and
`server/test/storage.s3.test.js` (the latter against an in-process
S3-compatible server that verifies request signatures), the API by
`server/test/integration/files.itest.js` on both drivers.

<!-- section: removed -->

## Removed

The files below no longer exist. Each group names what to use instead.

### Old migration files (`server/migrations/`)

Folded into `server/db/migrations/0001_baseline.sql`, which is applied with
`npm run db:migrate`:

- `20260308_cumulative_limits.sql`
- `20260613_add_session_platform.sql`
- `20260613_check_and_increment_usage.sql`
- `20260915_feature_usage_reservations.sql`
- `20260915_flashcard_completion_idempotency.sql`
- `20260916051939_repair_flashcard_completion_dependencies.sql`

Schema files and schema scripts from `server/scripts/`:

- `create-dashboard-tracking-tables.sql`: the activity, goals, achievements
  and daily-statistics tables and their functions are in the baseline.
- `create-password-reset-table.js`: created a `password_reset_tokens` table
  that nothing reads; password resets use the sign-in library's `verification`
  table, which is in the baseline.
- `apply-indexes.js`: applied an index file that was no longer in the
  repository; indexes are in the baseline.
- `migrate-student-types.sql`: a one-time rewrite of old study-level values
  that has already been applied; it has no replacement.

### Scripts for the previous database host

The server now needs only `DATABASE_URL` (see "Pointing the server at a
database"):

- `check-env.js`
- `check-supabase-auth.js`
- `create-supabase-user.js`
- `debug-files.js`
- `fix-missing-users.js`
- `get-db-url-guide.js`
- `setup-db-url.js`
- `sync-user-to-supabase.js`
- `test-student-type-update.js`
- `test-update-preferences.js`

### One-off scripts for the sign-in migration and the two-id scheme

Replaced by `0002_unified_user_ids.sql`, previewed with `npm run db:rehearse`
and checked with the queries under "Verifying an upgrade":

- `check-auth-accounts.js`
- `check-auth-status.js`
- `check-auth-tables.js`
- `check-id-mismatches.js`
- `check-specific-user.js`
- `check-user-references.js`
- `complete-auth-migration.js`
- `fix-user-sync.js`
- `list-users.js`
- `merge-user-accounts.js`
- `migrate-to-better-auth-full.js`
- `simple-user-migration.js`
- `verify-user-sync.js`

### Scripts that created accounts or set passwords directly

Accounts are created by signing up and passwords are changed through
"Forgot password"; administrators are managed with `npm run admin:grant` and
`npm run admin:revoke`:

- `create-admin-user.js`
- `create-admin-user-supabase.js`
- `create-user.js`
- `fix-user-password.js`
- `manage-admin-user.js`
- `reset-all-passwords.js`
- `reset-single-user.js`
- `reset-user-password.js`
- `setup-admin.js`

`setup-admin.js` read `server/database/admin_users_setup.sql`, which was not in
the repository. The `admin_users` table it would have created is not part of
the schema; an existing one is converted by `0002_unified_user_ids.sql`.

### Manual test scripts

These called a running server with fixed test credentials or used the old
module format and no longer ran. The automated tests replace them
(`npm test` and `npm run test:integration` in `server/`):

- `create-test-pptx.js`
- `final-markitdown-test.js`
- `run-mobile-tests.js`
- `test-concise-mode.js`
- `test-files-endpoint.js`
- `test-flashcard-endpoints.js`
- `test-mobile-fixes.js`
- `test-profile-persistence.js`
- `test-quiz-generation.js`
- `test-share-creation.js`
- `README-mobile-tests.md`
- `mobile-ui-test-checklist.md`

`clear-cache.js` is removed as well: it emptied an in-memory cache in its own
process, which had no effect on a running server. `clear-user-cache.js`, which
clears the shared Redis cache, remains.

The scripts that remain are described in `server/scripts/README.md`.

### Documents (`server/server-docs/`)

These described the earlier sign-in migration and the two-id scheme. This
document replaces them:

- `AUTH_CLEANUP_PLAN.md`
- `AUTH_CLEANUP_SUMMARY.md`
- `BETTER_AUTH_MIGRATION.md`
- `BETTER_AUTH_MIGRATION_COMPLETE.md`
- `BETTER_AUTH_MIGRATION_GUIDE.md`
- `BETTER_AUTH_MIGRATION_PLAN.md`
- `BETTER_AUTH_MIGRATION_SUMMARY.md`
- `BETTER_AUTH_PASSWORD_GUIDE.md`
- `BETTER_AUTH_UPDATE_SUMMARY.md`
- `CLIENT_AUTH_MIGRATION_GUIDE.md`
- `CURRENT_AUTH_STATUS.md`
- `MIGRATION_COMPLETE.md`
- `MIGRATION_GUIDE.md`
- `MOBILE_AUTH_FIX.md`
- `UUID_MAPPING_STATUS.md`
- `better-auth-migration.md`

Also removed because they described sign-in or architecture that no longer
exists (the sign-in section above is the reference now):

- `APPLE_SIGNIN_SETUP.md` (private-key based Apple setup; the server now only verifies Apple's signed token against `APPLE_CLIENT_ID` / `APPLE_WEB_CLIENT_ID`)
- `BETTER_AUTH_SESSION_GUIDE.md`
- `better-auth-endpoints.md`
- `CONSOLIDATION_PLAN.md`
- `ERROR_LOGGING_IMPROVEMENTS.md`
- `HYBRID_ARCHITECTURE_PLAN.md`

### Other files

- `.github/workflows/ci.yml` — the baseline ships without CI workflows. Every check it ran is an npm script: `npm test`, `npm run test:server:integration`, `npm run test:e2e`, `npm run lint`.
- `web/TESTING_GUIDE.md` and `web/NOTIFICATION_SYSTEM_ANALYSIS.md` — manual test notes for the previous database host; the first listed real accounts.
- `chat_test.png`, `design1-screenshot.jpeg` — screenshots of an earlier design that nothing referenced.
- `server/utils/getServiceSupabase.js`, `server/config/services.config.mjs` and the `@supabase/supabase-js`, `apple-signin-auth` and `google-auth-library` packages — no code uses them. Tables are read through `getDb()` (`server/config/services.config.js`), which returns the helper in `server/db`.
- The built-in fallback for `VAPID_PUBLIC_KEY`: without the variable, `GET /api/notifications/vapid-key` answers 503 `PUSH_NOT_CONFIGURED` instead of handing out a key the server cannot sign for.

### Test and debug endpoints

These answered any signed-in student and existed only for trying things by hand. None returned another student's data; they are gone so that nothing of the kind is left to grow.

- `GET /api/pdf/test` — a sample PDF.
- `GET /api/chat/cache/stats` — counters of the chat cache for the whole server.
- `POST /api/charts/test/:type` — a chart from sample data.
- `POST /api/share/test-create` and `POST /api/test/test-openrouter`, `POST /api/test/test-model-switch` (`server/routes/test-openrouter.routes.js`) — outside production only.

### Database objects no longer used

| Was | Now |
|---|---|
| `auth_id_mapping` table | `"user".id` is the id; the table is kept as `legacy_auth_id_mapping`. |
| `users` table | `"user"` and `profiles`; kept as `legacy_users`. |
| `admin_users` table | `"user".role = 'admin'`; kept as `legacy_admin_users`. |
| Row-level-security policies and the provider's `anon` / `authenticated` access | The server is the only client of the database and checks ownership in its own queries. |
| Opt-in database tests behind `FEATURE_USAGE_TEST_DATABASE_URL` and `FEATURE_USAGE_PGLITE_MODULE` | `server/test/integration/migrationFunctions.itest.js`, which runs in `npm run test:integration` without any setting. |
