/**
 * Upgrading a database as the previous host left it (see helpers/legacyFixture.js
 * for what is in it): the rehearsal reports the right numbers and changes
 * nothing; the real migration keeps every study row under the right user,
 * keeps everybody signed in, produces exactly the expected admins and loses
 * no user; running it again does nothing.
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';
import {
  ADMINS, ADMIN_PASSWORD_REPLACED, EXPECTED_ADMIN_EMAILS, GINA_SECOND_PROFILE, KATE, LEO, NOBODY, PEOPLE, STUDY_TABLES,
  buildLegacyDatabase, runScript, snapshotDatabase,
} from '../helpers/legacyFixture.js';
import { listMigrations, migrate } from '../../db/migrate.js';
import { formatReport, rehearse } from '../../scripts/db-rehearse.js';
import { setAdmin } from '../../scripts/grant-admin.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let database;
let pool;
let fixture;
let before; // snapshot of the legacy database
let files;

const q = async (text, params) => (await pool.query(text, params)).rows;
const one = async (text, params) => (await q(text, params))[0];
/** Sessions that must survive: everybody's except the ghosts' and the handed-over admin account's. */
const survivingSessions = () => fixture.sessions.filter((s) => s.person !== null && s.person !== ADMIN_PASSWORD_REPLACED);
const rowsOf = (snapshot, table) => (snapshot.data[`public.${table}`] ?? []).map((row) => JSON.parse(row));

async function withClient(fn) {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  database = await createTestDatabase({ migrated: false });
  pool = database.pool;
  fixture = await buildLegacyDatabase(pool);
  before = await snapshotDatabase(pool);
  files = (await listMigrations()).map((m) => m.name);
});

afterAll(async () => { await database?.drop(); });

describe('rehearsing the upgrade of a legacy database', () => {
  let report;

  it('leaves the database exactly as it was: same rows, same catalog', async () => {
    report = await withClient((client) => rehearse({ client }));
    const after = await snapshotDatabase(pool);
    expect(after.catalog).toEqual(before.catalog);
    expect(after.data).toEqual(before.data);
    // not even the migration ledger was created
    expect((await one(`SELECT to_regclass('public.schema_migrations') AS t`)).t).toBeNull();
  });

  it('says the upgrade would succeed and which files it would apply', () => {
    expect(report.ok).toBe(true);
    expect(report.error).toBeNull();
    expect(report.pending).toEqual(files);
    expect(report.wouldApply).toEqual(files);
    expect(report.verdict).toMatch(/^WOULD SUCCEED: \d+ migration\(s\) apply cleanly\. Nothing was changed/);
  });

  it('counts users, sessions and admins correctly', () => {
    const people = Object.values(PEOPLE);
    const keepId = people.filter((p) => p.authId === p.dataId).length;
    expect(report.users).toEqual({
      before: people.length,
      after: people.length + 1, // the admin who had no user account
      reidentified: people.length - keepId,
      alreadyCanonical: keepId,
      created: ['root@example.com'],
      missing: 0,
      nonUuidIdsAfter: 0,
    });
    const live = survivingSessions();
    expect(live).toHaveLength(24);
    expect(report.sessions).toEqual({
      before: fixture.sessions.length,
      after: live.length,
      preserved: live.length,
      repointed: live.filter((s) => PEOPLE[s.person].authId !== PEOPLE[s.person].dataId).length,
      removedOrphaned: fixture.sessions.filter((s) => s.person === null).length,
      endedForAdminPassword: 2,
      lost: 0,
    });
    expect(report.admins).toEqual({ before: ['erin@example.com'], after: EXPECTED_ADMIN_EMAILS });
  });

  it('lists the account that switches to its admin-dashboard password under its own heading', () => {
    expect(report.adminPasswordsReplaced).toEqual([
      { email: 'dave@example.com', userId: expect.stringMatching(UUID), sessionsEnded: 2, otherSignInMethods: [] },
    ]);
    const text = formatReport(report, { database: 'test' });
    expect(text).toContain('Admin accounts that switch to their admin-dashboard password');
    expect(text).toMatch(/\n {2}dave@example\.com {2}\(user id [0-9a-f-]{36}, 2 session\(s\) ended\)\n/);
    expect(text).toContain('2 ended because the account switches to its admin-dashboard password');
    // the verified admin is not in that list
    expect(text).not.toMatch(/\n {2}alice@example\.com {2}\(user id/);
  });

  it('shows row counts before and after for every table, with study data untouched', () => {
    const count = Object.fromEntries(report.tables.map((t) => [t.table, t]));
    for (const table of STUDY_TABLES) {
      expect(count[table].before, table).toBe(rowsOf(before, table).length);
      expect(count[table].after, table).toBe(count[table].before);
    }
    expect(count.users).toEqual({ table: 'users', before: 12, after: null });
    expect(count.legacy_users).toEqual({ table: 'legacy_users', before: null, after: 12 });
    expect(count.user).toMatchObject({ before: 13, after: 14 });
    expect(count.profiles).toMatchObject({ before: 11, after: 16 });
  });

  it('lists every decision and every row that belongs to no user', () => {
    const kinds = (kind) => report.notes.filter((n) => n.kind === kind).map((n) => n.detail);
    expect(kinds('user_id_conflict')).toEqual([expect.objectContaining({
      email: 'frank.second@example.com', contested_id: PEOPLE.frank.dataId, kept_by_old_id: PEOPLE.frank.authId,
    })]);
    expect(kinds('user_adopted_by_email')).toEqual([expect.objectContaining({
      email: 'carol@example.com', new_id: PEOPLE.carol.dataId, match: 'case_insensitive',
    })]);
    expect(kinds('user_id_minted').map((d) => d.email).sort()).toEqual(['Henry@Example.com', 'dave@example.com']);
    expect(kinds('profile_created').map((d) => d.email).sort())
      .toEqual(['Henry@Example.com', 'dave@example.com', 'erin@example.com', 'frank.second@example.com']);
    expect(kinds('duplicate_email_letter_case')).toHaveLength(1);
    expect(kinds('duplicate_profile_email')).toEqual([expect.objectContaining({ email: 'gina@example.com' })]);
    expect(kinds('admin_role_granted')).toEqual([expect.objectContaining({ user_email: 'alice@example.com', user_email_verified: true })]);
    expect(kinds('admin_password_replaced')).toEqual([expect.objectContaining({
      email: 'Dave@Example.com', user_email: 'dave@example.com', password_sign_in: 'replaced', sessions_deleted: 2, other_sign_in_methods: [],
    })]);
    expect(kinds('admin_user_created')).toEqual([expect.objectContaining({ email: 'root@example.com' })]);
    expect(kinds('admin_not_carried_over')).toEqual([expect.objectContaining({ email: 'bob@example.com' })]);
    expect(kinds('role_normalised').map((d) => d.was).sort()).toEqual(['(none)', 'superuser']);
    expect(kinds('orphaned_sessions_deleted')).toEqual([{ rows: 3 }]);
    expect(kinds('orphaned_accounts_deleted')).toEqual([{ rows: 1 }]);
    expect(kinds('user_ids_unified')).toEqual([expect.objectContaining({ users: 13, ids_changed: 11, ids_already_canonical: 2 })]);

    // Kate and the second "Gina" profile have data but no account; Leo's quiz and one stray attempt have no profile at all.
    const orphaned = Object.fromEntries(report.rowsWithoutUser.map((r) => [`${r.table}.${r.column}`, r.rows]));
    expect(orphaned).toMatchObject({
      'quizzes.user_id': 3, 'quiz_attempts.user_id': 3, 'files.user_id': 2, 'flashcard_decks.user_id': 2,
      'chat_conversations.user_id': 4, 'xp_transactions.user_id': 2,
    });
  });

  it('prints a readable report that ends with the verdict and never shows a session token', () => {
    const text = formatReport(report, { database: 'test' });
    expect(text).toContain('Pending:         0001_baseline.sql, 0002_unified_user_ids.sql');
    expect(text).toContain('11 get a new id');
    expect(text).toContain('2 already have their final id');
    expect(text).toContain('24 stay signed in as the same person');
    expect(text).toContain(`Admins after the upgrade (role = 'admin'): ${EXPECTED_ADMIN_EMAILS.join(', ')}`);
    expect(text).toContain('quizzes.user_id: 3');
    expect(text.trimEnd().split('\n').at(-1)).toMatch(/^WOULD SUCCEED/);
    expect(text).not.toContain('tok_');
  });

  it('works the same from the command line, exits 0, and still changes nothing', async () => {
    const result = await runScript('db-rehearse.js', ['--url', database.url, '--json']);
    expect(result.code, result.stderr).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.ok).toBe(true);
    expect(json.users.reidentified).toBe(11);
    expect(json.admins.after).toEqual(EXPECTED_ADMIN_EMAILS);
    expect(json.adminPasswordsReplaced.map((a) => a.email)).toEqual(['dave@example.com']);
    expect(json.sessions).toMatchObject({ preserved: 24, endedForAdminPassword: 2, lost: 0 });
    expect(result.stdout).not.toContain('tok_');

    const text = await runScript('db-rehearse.js', ['--url', database.url]);
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/WOULD SUCCEED/);
    expect(text.stdout).toContain('Admin accounts that switch to their admin-dashboard password');
    expect(await snapshotDatabase(pool)).toEqual(before);
  });
});

describe('upgrading a legacy database', () => {
  let migrateRun;

  beforeAll(async () => {
    migrateRun = await runScript('db-migrate.js', ['--url', database.url]);
  });

  it('applies every file and says so', async () => {
    expect(migrateRun.code, migrateRun.stderr + migrateRun.stdout).toBe(0);
    for (const file of files) expect(migrateRun.stdout).toContain(`applying ${file}`);
    expect(migrateRun.stdout).toContain(`Applied ${files.length} migration(s)`);
    expect((await q('SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name)).toEqual(files);
  });

  it('loses no user and gives each the id their data is stored under', async () => {
    const users = await q('SELECT id, uid::text AS uid, email FROM "user"');
    const byEmail = Object.fromEntries(users.map((u) => [u.email, u]));
    expect(users).toHaveLength(Object.keys(PEOPLE).length + 1);
    for (const [key, person] of Object.entries(PEOPLE)) {
      const user = byEmail[person.email];
      expect(user, key).toBeDefined();
      expect(user.id, key).toMatch(UUID);
      expect(user.uid, key).toBe(user.id);
      if (person.dataId) expect(user.id, key).toBe(person.dataId);
    }
    // Two accounts were mapped to one id: the older keeps it, the newer got its own.
    expect(byEmail['frank.second@example.com'].id).not.toBe(PEOPLE.frank.dataId);
    // Same address in different letter case: two separate people, as before.
    expect(byEmail['Henry@Example.com'].id).not.toBe(byEmail['henry@example.com'].id);
    // Nobody was handed a profile that belongs to someone without an account.
    const taken = users.map((u) => u.id);
    expect(taken).not.toContain(GINA_SECOND_PROFILE);
    expect(taken).not.toContain(KATE.dataId);
    expect(new Set(taken).size).toBe(taken.length);
  });

  it('gives every user a profile', async () => {
    expect(await q('SELECT u.email FROM "user" u WHERE NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = u.uid)')).toEqual([]);
    // existing profiles were not replaced
    expect((await one('SELECT full_name, total_xp FROM profiles WHERE id = $1', [PEOPLE.alice.dataId])))
      .toEqual({ full_name: 'alice (profile)', total_xp: 120 });
    // a profile created by the upgrade has no study level yet, so the app asks for one
    expect(await one('SELECT email, student_type FROM profiles WHERE id = $1', [PEOPLE.erin.dataId]))
      .toEqual({ email: 'erin@example.com', student_type: null });
    expect((await one('SELECT student_type FROM profiles WHERE id = $1', [PEOPLE.alice.dataId])).student_type).toBe('high_school');
  });

  it('keeps every study row, unchanged, under the same owner', async () => {
    const after = await snapshotDatabase(pool);
    for (const table of STUDY_TABLES) {
      const now = new Map(rowsOf(after, table).map((row) => [row.id, row]));
      const then = rowsOf(before, table);
      expect(now.size, table).toBe(then.length);
      for (const row of then) {
        // new columns may have been added; nothing that was there changed
        expect(now.get(row.id), `${table} ${row.id}`).toMatchObject(row);
      }
    }
  });

  it('shows each person their own data when they sign in with their old session', async () => {
    for (const key of ['alice', 'bob', 'carol', 'frank', 'gina', 'henry', 'ivy', 'zoe', 'nora']) {
      const row = await one(
        `SELECT u.email,
                (SELECT array_agg(title) FROM quizzes WHERE user_id = u.uid) AS quizzes,
                (SELECT array_agg(name) FROM flashcard_decks WHERE user_id = u.uid) AS decks,
                (SELECT array_agg(name) FROM files WHERE user_id = u.uid) AS files,
                (SELECT count(*)::int FROM chat_conversations WHERE user_id = u.uid) AS messages,
                (SELECT count(*)::int FROM xp_transactions WHERE user_id = u.uid) AS xp_rows
         FROM session s JOIN "user" u ON u.id = s."userId" WHERE s.token = $1`,
        [fixture.sessions.find((s) => s.person === key).token]);
      expect(row, key).toEqual({
        email: PEOPLE[key].email, quizzes: [`${key} quiz`], decks: [`${key} deck`], files: [`${key}.pdf`], messages: 2, xp_rows: 1,
      });
    }
    // The accounts that had no data start empty rather than with someone else's.
    for (const key of ['dave', 'erin', 'frankTwo', 'henryUpper']) {
      const row = await one(
        `SELECT (SELECT count(*)::int FROM quizzes WHERE user_id = u.uid) AS quizzes FROM "user" u WHERE u.email = $1`, [PEOPLE[key].email]);
      expect(row.quizzes, key).toBe(0);
    }
  });

  it('keeps every session token valid and pointing at the same person', async () => {
    const sessions = await q('SELECT s.id, s.token, s."expiresAt", u.email FROM session s JOIN "user" u ON u.id = s."userId"');
    const byToken = new Map(sessions.map((s) => [s.token, s]));
    const live = survivingSessions();
    expect(sessions).toHaveLength(live.length);
    for (const { token, person } of live) {
      expect(byToken.get(token)?.email, token).toBe(PEOPLE[person].email);
    }
    // nothing about a session changed except whom it points at
    const now = new Map((await q('SELECT to_jsonb(s) AS row FROM session s')).map((s) => [s.row.token, s.row]));
    const kept = new Set(live.map((s) => s.token));
    for (const session of rowsOf(before, 'session').filter((s) => kept.has(s.token))) {
      const rest = { ...session };
      delete rest.userId;
      expect(now.get(rest.token), rest.token).toMatchObject(rest);
    }
    expect((await one('SELECT count(*)::int AS n FROM session WHERE token LIKE $1', ['tok_ghost%'])).n).toBe(0);
  });

  it('keeps every sign-in method with its password, and drops only those of users that do not exist', async () => {
    const accounts = await q('SELECT a.id, a."accountId", a."userId", a.password, u.email FROM account a JOIN "user" u ON u.id = a."userId"');
    for (const [key, person] of Object.entries(PEOPLE)) {
      const account = accounts.find((a) => a.id === `acc_${key}`);
      expect(account, key).toMatchObject({ email: person.email });
      // one account is handed over to its admin (next tests); every other password is untouched
      if (key !== ADMIN_PASSWORD_REPLACED) expect(account.password, key).toBe(`scrypt-hash-of-${key}`);
      // credential accounts carry the user id as their account id
      expect(account.accountId, key).toBe(account.userId);
    }
    expect((await one(`SELECT count(*)::int AS n FROM account WHERE id = 'acc_ghost'`)).n).toBe(0);
    // a pending password reset still finds its user
    expect((await one(`SELECT value FROM verification WHERE id = 'ver_1'`)).value).toBe(PEOPLE.alice.dataId);
  });

  it('yields exactly the expected admins', async () => {
    const admins = (await q(`SELECT email FROM "user" WHERE role = 'admin' ORDER BY email`)).map((r) => r.email);
    expect(admins).toEqual(EXPECTED_ADMIN_EMAILS);
    // every other role is 'user', including the ones that were empty or unknown
    expect(await q(`SELECT DISTINCT role FROM "user" WHERE role <> 'admin'`)).toEqual([{ role: 'user' }]);
  });

  it('creates an account for an admin who had none, with the same password', async () => {
    const root = await one(
      `SELECT u.id, u.email, a."providerId", a."accountId", a.password
       FROM "user" u JOIN account a ON a."userId" = u.id WHERE u.email = 'root@example.com'`);
    expect(root).toMatchObject({ id: ADMINS.root.id, providerId: 'credential', accountId: ADMINS.root.id });
    expect(bcrypt.compareSync(ADMINS.root.password, root.password)).toBe(true);
    expect((await one('SELECT count(*)::int AS n FROM profiles WHERE id = $1', [root.id])).n).toBe(1);
  });

  it('lets an admin whose user account has a verified address keep that account as it is', async () => {
    const alice = await one(
      `SELECT u.role, u."emailVerified" AS verified, a.password,
              (SELECT array_agg(s.token ORDER BY s.token) FROM session s WHERE s."userId" = u.id) AS tokens
       FROM "user" u JOIN account a ON a."userId" = u.id WHERE u.email = 'alice@example.com'`);
    expect(alice).toEqual({
      role: 'admin', verified: true, password: 'scrypt-hash-of-alice',
      tokens: fixture.sessions.filter((s) => s.person === 'alice').map((s) => s.token).sort(),
    });
    expect(bcrypt.compareSync(ADMINS.alice.password, alice.password)).toBe(false);
  });

  it('hands an admin account with an unverified address over to the admin password and signs it out', async () => {
    const dave = await one(`SELECT id, role, "emailVerified" AS verified FROM "user" WHERE email = 'dave@example.com'`);
    expect(dave).toMatchObject({ role: 'admin', verified: false });
    // exactly one password sign-in method, and it is the admin's: the password set at sign-up no longer works
    const accounts = await q(`SELECT id, "providerId", "accountId", password FROM account WHERE "userId" = $1`, [dave.id]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ id: 'acc_dave', providerId: 'credential', accountId: dave.id });
    expect(accounts[0].password).toBe((await one(`SELECT password_hash FROM legacy_admin_users WHERE email = 'Dave@Example.com'`)).password_hash);
    expect(bcrypt.compareSync(ADMINS.dave.password, accounts[0].password)).toBe(true);
    expect(accounts[0].password).not.toBe('scrypt-hash-of-dave');
    // every session of that account is gone
    expect((await one('SELECT count(*)::int AS n FROM session WHERE "userId" = $1', [dave.id])).n).toBe(0);
    expect((await one(`SELECT count(*)::int AS n FROM session WHERE token LIKE 'tok_dave%'`)).n).toBe(0);
    const note = await one(`SELECT detail FROM migration_notes WHERE kind = 'admin_password_replaced'`);
    expect(note.detail).toMatchObject({ user_email: 'dave@example.com', user_id: dave.id, sessions_deleted: 2, password_sign_in: 'replaced' });
    expect(note.detail.explanation).toMatch(/admin-dashboard password.*signed out once/);
    expect((await one(`SELECT count(*)::int AS n FROM migration_notes WHERE kind = 'admin_password_replaced'`)).n).toBe(1);
  });

  it('keeps rows that belong to no user, and says where they are', async () => {
    expect((await one('SELECT count(*)::int AS n FROM quiz_attempts WHERE user_id = $1', [NOBODY])).n).toBe(1);
    expect((await one('SELECT count(*)::int AS n FROM quizzes WHERE user_id = $1', [LEO.dataId])).n).toBe(1);
    expect((await one('SELECT count(*)::int AS n FROM files WHERE user_id = $1', [KATE.dataId])).n).toBe(1);
    expect((await one('SELECT count(*)::int AS n FROM profiles WHERE id = ANY($1::uuid[])', [[KATE.dataId, GINA_SECOND_PROFILE]])).n).toBe(2);
    const notes = await q(`SELECT detail FROM migration_notes WHERE kind = 'rows_without_user'`);
    const noted = Object.fromEntries(notes.map((n) => [n.detail.table, n.detail.rows]));
    expect(noted).toMatchObject({ quizzes: 3, quiz_attempts: 3, files: 2 });
    expect((await one(`SELECT detail FROM migration_notes WHERE kind = 'profiles_without_user'`)).detail.profiles).toBe(2);
  });

  it('moves rows that were stored under a sign-in id to the canonical id', async () => {
    const tokens = await q('SELECT token, user_id FROM push_tokens ORDER BY token');
    expect(tokens).toEqual([
      { token: 'ExponentPushToken[alice-phone]', user_id: PEOPLE.alice.dataId },
      { token: 'ExponentPushToken[ivy-phone]', user_id: PEOPLE.ivy.dataId },
    ]);
  });

  it('records old id → new id for every user whose id changed', async () => {
    const map = Object.fromEntries((await q('SELECT old_id, new_id, how FROM legacy_user_ids')).map((r) => [r.old_id, r]));
    expect(Object.keys(map)).toHaveLength(11);
    expect(map[PEOPLE.alice.authId]).toMatchObject({ new_id: PEOPLE.alice.dataId, how: 'mapping' });
    expect(map[PEOPLE.carol.authId]).toMatchObject({ new_id: PEOPLE.carol.dataId, how: 'adopted_by_email' });
    expect(map[PEOPLE.ivy.authId]).toMatchObject({ new_id: PEOPLE.ivy.dataId, how: 'mapping' });
    expect(map[PEOPLE.dave.authId].how).toBe('minted');
    expect(map[PEOPLE.frankTwo.authId].how).toBe('conflict_new_id');
    expect(map[PEOPLE.bob.authId]).toBeUndefined();
  });

  it('keeps the old tables under a legacy_ name and nothing points at them', async () => {
    const exists = async (name) => (await one('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${name}`])).present;
    for (const name of ['users', 'auth_id_mapping', 'admin_users']) expect(await exists(name), name).toBe(false);
    expect((await one('SELECT count(*)::int AS n FROM legacy_users')).n).toBe(12);
    expect((await one('SELECT count(*)::int AS n FROM legacy_auth_id_mapping')).n).toBe(9);
    expect((await one('SELECT count(*)::int AS n FROM legacy_admin_users')).n).toBe(4);
    const pointing = await q(`
      SELECT c.conrelid::regclass::text AS tbl, c.conname FROM pg_constraint c
      WHERE c.contype = 'f' AND (c.confrelid = 'public.legacy_users'::regclass
         OR c.confrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'auth'::regnamespace))`);
    expect(pointing).toEqual([]);
    const fks = await q(`
      SELECT c.conrelid::regclass::text AS tbl, c.conname, c.confrelid::regclass::text AS target
      FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`);
    const target = (tbl, name) => fks.find((f) => f.tbl === tbl && f.conname === name)?.target;
    expect(target('profiles', 'profiles_id_fkey')).toBe('"user"');
    expect(target('files', 'files_user_id_fkey')).toBe('profiles');
    expect(target('quizzes', 'quizzes_user_id_fkey')).toBe('profiles');
    expect(target('xp_transactions', 'xp_transactions_user_id_fkey')).toBe('profiles');
    expect(target('user_blocklist', 'user_blocklist_blocked_user_id_fkey')).toBe('profiles');
    expect(fks.filter((f) => f.conname.endsWith('_p'))).toEqual([]);
  });

  it('removes what the previous host added: policies, row-level security, its roles\' access', async () => {
    expect((await one('SELECT count(*)::int AS n FROM pg_policies')).n).toBe(0);
    expect((await one(`SELECT count(*)::int AS n FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND (c.relrowsecurity OR c.relforcerowsecurity)`)).n).toBe(0);
    expect((await one(`SELECT column_default FROM information_schema.columns WHERE table_name = 'folders' AND column_name = 'user_id'`)).column_default).toBeNull();
    if (fixture.hostRoles) {
      const access = await one(`
        SELECT has_table_privilege('anon', 'public.profiles', 'SELECT') AS anon_profiles,
               has_table_privilege('authenticated', 'public.quizzes', 'SELECT, INSERT, UPDATE, DELETE') AS authenticated_quizzes,
               has_table_privilege('authenticated', 'public."user"', 'SELECT') AS authenticated_user,
               has_table_privilege('anon', 'public.legacy_admin_users', 'SELECT') AS anon_admins,
               has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE') AS anon_definer`);
      expect(access).toEqual({
        anon_profiles: false, authenticated_quizzes: false, authenticated_user: false, anon_admins: false, anon_definer: false,
      });
    }
  });

  it('replaces functions that had an older signature, and they work on the upgraded tables', async () => {
    const versions = await q(`
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('award_xp', 'get_chat_file_chunks', 'get_user_stats')
      ORDER BY 1`);
    expect(versions).toEqual([
      { proname: 'award_xp', args: 'p_user_id uuid, p_amount integer, p_reason text, p_source_type text, p_source_id text, p_metadata jsonb' },
      { proname: 'get_chat_file_chunks', args: 'p_file_ids uuid[], p_chunk_limit integer, p_user_id uuid' },
      { proname: 'get_user_stats', args: 'p_user_id uuid' },
    ]);
    const alice = PEOPLE.alice.dataId;
    // a source id that is not a UUID (the old column was uuid)
    const xp = await one(`SELECT * FROM award_xp($1, 100, 'Daily login', 'daily_login', '2026-03-01')`, [alice]);
    expect(xp).toEqual({ new_total_xp: 220, new_level: 2, new_level_name: 'Rising Star', level_changed: true });
    expect(await one('SELECT * FROM get_user_stats($1)', [alice])).toMatchObject({ total_quizzes: 1, total_questions: 5, correct_answers: 4, average_score: 80, total_sessions: 1 });
    expect((await one('SELECT * FROM get_user_quizzes($1)', [alice]))).toMatchObject({ title: 'alice quiz', tags: ['biology'], attempts: 1, best_score: 80 });
    expect((await q('SELECT * FROM get_user_chat_sessions($1)', [alice]))[0]).toMatchObject({ title: 'alice chat', message_count: 2 });

    const deck = await one('SELECT id FROM flashcard_decks WHERE user_id = $1', [alice]);
    const cards = (await q('SELECT id FROM flashcards WHERE deck_id = $1', [deck.id])).map((c) => c.id);
    const done = await one(
      `SELECT * FROM complete_flashcard_session($1, $2, $3::uuid[], 2, now() - interval '5 minutes', now(), 'after-upgrade')`, [alice, deck.id, cards]);
    expect(done).toMatchObject({ duplicate: false, points_earned: 5 });
    const reserved = await one(`SELECT * FROM reserve_feature_usage(gen_random_uuid(), $1, 'quiz', 'daily', 3, CURRENT_DATE, CURRENT_DATE)`, [alice]);
    expect(reserved).toEqual({ allowed: true, current_usage: 1 });
    // a message id chosen by a client need not be a UUID any more
    await pool.query(`INSERT INTO chat_conversations (user_id, session_id, message_id, role, content) SELECT $1, id, 'local-1717', 'user', 'hi' FROM study_sessions WHERE user_id = $1`, [alice]);
  });

  it('enforces the new rules for rows written from now on', async () => {
    await expect(pool.query(`INSERT INTO "user" (id, name, email) VALUES ('k3J9xQ2mZ7pLr8Tn4VbW6yHs1DcF0aGe', 'x', 'new@example.com')`)).rejects.toMatchObject({ code: '22P02' });
    await expect(pool.query(`INSERT INTO profiles (id, email) VALUES (gen_random_uuid(), 'nobody@example.com')`)).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(`INSERT INTO quizzes (user_id, title) VALUES (gen_random_uuid(), 'orphan')`)).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(`UPDATE "user" SET role = 'superuser' WHERE email = 'zoe@example.com'`)).rejects.toMatchObject({ code: '23514' });
  });

  it('does nothing when run again', async () => {
    const snapshot = await snapshotDatabase(pool);
    const second = await migrate({ connectionString: database.url });
    expect(second.applied).toEqual([]);
    const cli = await runScript('db-migrate.js', ['--url', database.url]);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toMatch(/Up to date/);
    const rehearsal = await runScript('db-rehearse.js', ['--url', database.url]);
    expect(rehearsal.code).toBe(0);
    expect(rehearsal.stdout).toMatch(/UP TO DATE: there is nothing to apply/);
    expect(await snapshotDatabase(pool)).toEqual(snapshot);
  });

  it('changes nothing either when the two files are applied again by hand', async () => {
    const strip = (snapshot) => JSON.parse(JSON.stringify(snapshot, (key, value) => (key === 'oid' ? undefined : value)));
    const snapshot = strip(await snapshotDatabase(pool));
    const all = await listMigrations();
    await withClient(async (client) => {
      for (const migration of all.slice(0, 2)) {
        await client.query('BEGIN');
        await client.query(migration.sql);
        await client.query('COMMIT');
      }
    });
    expect(strip(await snapshotDatabase(pool))).toEqual(snapshot);
  });
});

describe('the previous host\'s auth schema after the upgrade', () => {
  it('can be dropped without taking anything of the application with it', async () => {
    const publicOnly = (snapshot) => ({
      data: Object.fromEntries(Object.entries(snapshot.data).filter(([table]) => table.startsWith('public.'))),
      relations: snapshot.catalog.relations.filter((r) => r.schema === 'public'),
      columns: snapshot.catalog.columns.filter((c) => c.table_schema === 'public'),
      constraints: snapshot.catalog.constraints.filter((c) => c.schema === 'public'),
      functions: snapshot.catalog.functions.filter((f) => f.schema === 'public'),
    });
    const beforeDrop = publicOnly(await snapshotDatabase(pool));
    await pool.query('DROP SCHEMA auth CASCADE');
    expect(publicOnly(await snapshotDatabase(pool))).toEqual(beforeDrop);
  });
});

describe('granting and revoking admin rights', () => {
  it('sets and clears the role and prints the resulting admin list', async () => {
    const granted = await runScript('grant-admin.js', ['grant', 'Bob@Example.com', '--url', database.url]);
    expect(granted.code, granted.stderr).toBe(0);
    expect(granted.stdout).toContain('bob@example.com is now an admin.');
    expect(granted.stdout).toContain(`Admins: ${[...EXPECTED_ADMIN_EMAILS, 'bob@example.com'].sort().join(', ')}`);
    expect((await one(`SELECT role FROM "user" WHERE email = 'bob@example.com'`)).role).toBe('admin');

    const again = await withClient((client) => setAdmin(client, 'grant', 'bob@example.com'));
    expect(again).toMatchObject({ ok: true, changed: false });

    const revoked = await runScript('grant-admin.js', ['revoke', 'bob@example.com', '--url', database.url]);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toContain('bob@example.com is no longer an admin.');
    expect(revoked.stdout).toContain(`Admins: ${EXPECTED_ADMIN_EMAILS.join(', ')}`);
    // nobody was signed out
    expect((await one(`SELECT count(*)::int AS n FROM session s JOIN "user" u ON u.id = s."userId" WHERE u.email = 'bob@example.com'`)).n).toBe(2);
  });

  it('refuses an address without an account, and an ambiguous one', async () => {
    const missing = await runScript('grant-admin.js', ['grant', 'stranger@example.com', '--url', database.url]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/No user with the e-mail address stranger@example.com/);

    // two accounts differ only in letter case: the exact spelling picks one, anything else is refused
    const ambiguous = await withClient((client) => setAdmin(client, 'grant', 'HENRY@example.com'));
    expect(ambiguous.ok).toBe(false);
    const exact = await withClient((client) => setAdmin(client, 'grant', 'Henry@Example.com'));
    expect(exact).toMatchObject({ ok: true, changed: true });
    expect(exact.admins).toContain('Henry@Example.com');
    expect(exact.admins).not.toContain('henry@example.com');
    await withClient((client) => setAdmin(client, 'revoke', 'Henry@Example.com'));

    const usage = await runScript('grant-admin.js', ['grant', '--url', database.url]);
    expect(usage.code).toBe(1);
    expect((await q(`SELECT email FROM "user" WHERE role = 'admin' ORDER BY email`)).map((r) => r.email)).toEqual(EXPECTED_ADMIN_EMAILS);
  });
});

describe('turning admin_users into the admin role, case by case', () => {
  const ID = {
    google: 'a0000000-0000-4000-8000-000000000001',
    nohash: 'a0000000-0000-4000-8000-000000000002',
    twinUnverified: 'a0000000-0000-4000-8000-000000000003',
    twinVerified: 'a0000000-0000-4000-8000-000000000004',
  };
  const PASSWORD = 'case-by-case-admin-password';
  let db;
  let sql;
  const rows = async (text, params) => (await db.pool.query(text, params)).rows;

  async function apply(file) {
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(file.sql);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    db = await createTestDatabase({ migrated: false });
    sql = (await listMigrations()).slice(0, 2);
    await apply(sql[0]);
    const hash = bcrypt.hashSync(PASSWORD, 4);
    await db.pool.query(`
      INSERT INTO "user" (id, name, email, "emailVerified", "createdAt") VALUES
        ('${ID.google}', 'g', 'google-only@example.com', false, '2024-01-01'),
        ('${ID.nohash}', 'n', 'nohash@example.com', false, '2024-01-02'),
        ('${ID.twinUnverified}', 't', 'twin@example.com', false, '2024-01-03'),
        ('${ID.twinVerified}', 'T', 'Twin@Example.com', true, '2024-01-04');
      INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt") VALUES
        ('acc_google', 'google-subject-1', 'google', '${ID.google}', NULL, now(), now()),
        ('acc_nohash', '${ID.nohash}', 'credential', '${ID.nohash}', 'hash-of-nohash', now(), now()),
        ('acc_twin_u', '${ID.twinUnverified}', 'credential', '${ID.twinUnverified}', 'hash-of-twin-unverified', now(), now()),
        ('acc_twin_v', '${ID.twinVerified}', 'credential', '${ID.twinVerified}', 'hash-of-twin-verified', now(), now());
      INSERT INTO session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
        SELECT 'ses_' || u.id, 'tok_' || u.id, u.id, now() + interval '7 days', now(), now() FROM "user" u;
      CREATE TABLE admin_users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, password_hash text, is_active boolean DEFAULT true);
    `);
    await db.pool.query(
      `INSERT INTO admin_users (email, password_hash) VALUES ('google-only@example.com', $1), ('nohash@example.com', NULL), ('twin@example.com', $1)`,
      [hash],
    );
    await apply(sql[1]);
  });
  afterAll(async () => { await db?.drop(); });

  const state = async (id) => (await rows(
    `SELECT u.role,
            (SELECT count(*)::int FROM session s WHERE s."userId" = u.id) AS sessions,
            (SELECT jsonb_object_agg(a."providerId", a.password) FROM account a WHERE a."userId" = u.id) AS passwords
     FROM "user" u WHERE u.id = $1`, [id]))[0];

  it('gives an unverified account without a password sign-in the admin password, and signs it out', async () => {
    const google = await state(ID.google);
    expect(google).toMatchObject({ role: 'admin', sessions: 0 });
    expect(Object.keys(google.passwords).sort()).toEqual(['credential', 'google']);
    expect(bcrypt.compareSync(PASSWORD, google.passwords.credential)).toBe(true);
    const [account] = await rows(`SELECT "accountId" FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [ID.google]);
    expect(account.accountId).toBe(ID.google);
    // the other way into the account is named, so the operator can judge it
    const [note] = await rows(`SELECT detail FROM migration_notes WHERE kind = 'admin_password_replaced'`);
    expect(note.detail).toMatchObject({
      user_id: ID.google, user_email: 'google-only@example.com', password_sign_in: 'created', sessions_deleted: 1, other_sign_in_methods: ['google'],
    });
  });

  it('does not promote an unverified account when the admin entry has no password to prove who it is', async () => {
    expect(await state(ID.nohash)).toEqual({ role: 'user', sessions: 1, passwords: { credential: 'hash-of-nohash' } });
    const notes = await rows(`SELECT detail FROM migration_notes WHERE kind = 'admin_not_carried_over'`);
    expect(notes.map((n) => n.detail)).toEqual([expect.objectContaining({ email: 'nohash@example.com', user_id: ID.nohash })]);
  });

  it('prefers the account whose address is verified when two differ only in letter case', async () => {
    expect(await state(ID.twinVerified)).toEqual({ role: 'admin', sessions: 1, passwords: { credential: 'hash-of-twin-verified' } });
    expect(await state(ID.twinUnverified)).toEqual({ role: 'user', sessions: 1, passwords: { credential: 'hash-of-twin-unverified' } });
    const [note] = await rows(`SELECT detail FROM migration_notes WHERE kind = 'admin_role_granted'`);
    expect(note.detail).toMatchObject({ user_id: ID.twinVerified, user_email_verified: true, accounts_with_this_email: 2 });
    expect((await rows(`SELECT email FROM "user" WHERE role = 'admin'`)).map((r) => r.email).sort())
      .toEqual(['Twin@Example.com', 'google-only@example.com']);
  });

  it('never replaces a password again once the table has become legacy_admin_users', async () => {
    // the admin changes their password and signs in; then the file is applied again by hand
    await db.pool.query(`UPDATE account SET password = 'changed-later' WHERE "userId" = $1 AND "providerId" = 'credential'`, [ID.google]);
    await db.pool.query(
      `INSERT INTO session (id, token, "userId", "expiresAt", "createdAt", "updatedAt") VALUES ('ses_new', 'tok_new', $1, now() + interval '7 days', now(), now())`,
      [ID.google],
    );
    const notesBefore = await rows('SELECT id, kind, detail FROM migration_notes ORDER BY id');
    await apply(sql[1]);
    const google = await state(ID.google);
    expect(google).toMatchObject({ role: 'admin', sessions: 1 });
    expect(google.passwords.credential).toBe('changed-later');
    expect(await rows('SELECT id, kind, detail FROM migration_notes ORDER BY id')).toEqual(notesBefore);
    expect((await rows(`SELECT to_regclass('public.admin_users') AS t`))[0].t).toBeNull();
  });
});
