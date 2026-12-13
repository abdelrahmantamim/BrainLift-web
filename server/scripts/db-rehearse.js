#!/usr/bin/env node
/**
 * Preview a schema upgrade without changing the database.
 *
 *   npm run db:rehearse                     uses DATABASE_URL (environment or server/.env)
 *   npm run db:rehearse -- --url <url>      a specific database
 *   npm run db:rehearse -- --json           the report as JSON
 *
 * All pending migrations are applied inside ONE transaction, the result is
 * inspected, and the transaction is rolled back. Nothing is committed. While
 * it runs it holds the same table locks as the real upgrade, so rehearse on a
 * restored copy or at a quiet time.
 *
 * Exit code: 0 the upgrade would succeed, 1 a migration would fail (the report
 * names the file and the error), 2 could not connect.
 */
import { migrate } from '../db/migrate.js';
import {
  EXIT_CANNOT_CONNECT, EXIT_FAILED, EXIT_OK,
  connect, describeDatabase, isMain, parseArgs, resolveDatabaseUrl,
} from './lib/cli.js';
import { migrationStatus } from './db-migrate.js';

const quote = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;

async function tableExists(client, name) {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${quote(name)}`]);
  return rows[0].present;
}

/** Exact row count of every table in `public`. */
async function rowCounts(client) {
  const { rows: tables } = await client.query(`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`);
  const counts = new Map();
  for (const { name } of tables) {
    const { rows } = await client.query(`SELECT count(*)::bigint AS n FROM public.${quote(name)}`);
    counts.set(name, Number(rows[0].n));
  }
  return counts;
}

/** Users, sessions and admins as they are at this point of the transaction. */
async function identitySnapshot(client) {
  const snapshot = { users: [], sessions: [], admins: [], noteIds: new Set() };
  if (await tableExists(client, 'user')) {
    const { rows: columns } = await client.query(`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user'`);
    const hasRole = columns.some((c) => c.column_name === 'role');
    const { rows } = await client.query(
      `SELECT id::text AS id, email, ${hasRole ? 'role' : 'NULL::text AS role'} FROM "user" ORDER BY email, id`,
    );
    snapshot.users = rows;
    snapshot.admins = rows.filter((u) => u.role === 'admin').map((u) => u.email).sort();
  }
  if (await tableExists(client, 'session')) {
    // Tokens identify sessions across the upgrade; they stay in memory and are never printed.
    const { rows } = await client.query(`
      SELECT s.token, s."userId"::text AS user_id, u.email
      FROM session s LEFT JOIN "user" u ON u.id::text = s."userId"::text`);
    snapshot.sessions = rows;
  }
  if (await tableExists(client, 'migration_notes')) {
    const { rows } = await client.query('SELECT id FROM migration_notes');
    snapshot.noteIds = new Set(rows.map((r) => String(r.id)));
  }
  return snapshot;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * @param {Set<string>} handedOver  e-mail addresses of accounts whose password the upgrade
 *        replaces with an admin-dashboard password; their sessions are ended on purpose
 */
function compareIdentities(before, after, handedOver) {
  // "user".email is unique, so it identifies a person on both sides.
  const afterByEmail = new Map(after.users.map((u) => [u.email, u]));
  const beforeEmails = new Set(before.users.map((u) => u.email));
  let reidentified = 0;
  let unchanged = 0;
  let missing = 0;
  for (const user of before.users) {
    const now = afterByEmail.get(user.email);
    if (!now) missing += 1;
    else if (now.id === user.id) unchanged += 1;
    else reidentified += 1;
  }
  const afterTokens = new Map(after.sessions.map((s) => [s.token, s]));
  let preserved = 0;
  let repointed = 0;
  let removedOrphaned = 0;
  let endedForAdminPassword = 0;
  let lost = 0;
  for (const session of before.sessions) {
    const now = afterTokens.get(session.token);
    if (!now) {
      // A session whose user row did not exist could not be used by anyone.
      if (session.email === null) removedOrphaned += 1;
      else if (handedOver.has(session.email)) endedForAdminPassword += 1;
      else lost += 1;
    } else if (now.email === session.email && now.email !== null) {
      preserved += 1;
      if (now.user_id !== session.user_id) repointed += 1;
    } else {
      lost += 1;
    }
  }
  return {
    users: {
      before: before.users.length,
      after: after.users.length,
      reidentified,
      alreadyCanonical: unchanged,
      created: after.users.filter((u) => !beforeEmails.has(u.email)).map((u) => u.email),
      missing,
      nonUuidIdsAfter: after.users.filter((u) => !UUID.test(u.id)).length,
    },
    sessions: {
      before: before.sessions.length,
      after: after.sessions.length,
      preserved,
      repointed,
      removedOrphaned,
      endedForAdminPassword,
      lost,
    },
    admins: { before: before.admins, after: after.admins },
  };
}

/**
 * Run the pending migrations in a transaction that is always rolled back and
 * describe what they would do.
 *
 * @param {object} options
 * @param {import('pg').Client} options.client  an open connection
 * @param {string} [options.dir]  migrations directory (defaults to server/db/migrations)
 */
export async function rehearse({ client, dir }) {
  const status = await migrationStatus(client, { dir });
  const report = {
    ok: true,
    wouldChangeNothing: status.pending.length === 0,
    pending: status.pending,
    alreadyApplied: status.applied.map((m) => m.name),
    wouldApply: [],
    error: null,
    tables: [],
    users: null,
    sessions: null,
    admins: null,
    adminPasswordsReplaced: [],
    notes: [],
    rowsWithoutUser: [],
  };

  const captured = {};
  try {
    const result = await migrate({
      client,
      dir,
      dryRun: true,
      inspect: async (tx, phase) => {
        captured[phase] = { counts: await rowCounts(tx), identity: await identitySnapshot(tx) };
        if (phase === 'after' && (await tableExists(tx, 'migration_notes'))) {
          const { rows } = await tx.query('SELECT id, kind, detail FROM migration_notes ORDER BY created_at, id');
          const known = captured.before.identity.noteIds;
          report.notes = rows.filter((r) => !known.has(String(r.id))).map(({ kind, detail }) => ({ kind, detail }));
        }
      },
    });
    report.wouldApply = result.applied;
  } catch (error) {
    report.ok = false;
    report.error = { migration: error.migration ?? null, message: error.message };
  }

  if (captured.before && captured.after) {
    const names = new Set([...captured.before.counts.keys(), ...captured.after.counts.keys()]);
    report.tables = [...names].sort().map((table) => ({
      table,
      before: captured.before.counts.get(table) ?? null,
      after: captured.after.counts.get(table) ?? null,
    }));
    report.adminPasswordsReplaced = report.notes
      .filter((n) => n.kind === 'admin_password_replaced')
      .map((n) => ({
        email: n.detail.user_email,
        userId: n.detail.user_id,
        sessionsEnded: n.detail.sessions_deleted,
        otherSignInMethods: n.detail.other_sign_in_methods ?? [],
      }));
    Object.assign(report, compareIdentities(
      captured.before.identity, captured.after.identity, new Set(report.adminPasswordsReplaced.map((a) => a.email)),
    ));
    report.rowsWithoutUser = report.notes
      .filter((n) => n.kind === 'rows_without_user')
      .map((n) => ({ table: n.detail.table, column: n.detail.column, rows: n.detail.rows }));
  }

  if (!report.ok) {
    report.verdict = `WOULD FAIL: ${report.error.message}. Nothing was changed.`;
  } else if (report.wouldChangeNothing) {
    report.verdict = 'UP TO DATE: there is nothing to apply.';
  } else if (report.users && (report.users.missing > 0 || report.sessions.lost > 0 || report.users.nonUuidIdsAfter > 0)) {
    // The migrations ran, but would lose a user or a live session: treat it as a failure.
    report.ok = false;
    report.error = {
      migration: null,
      message: `${report.users.missing} user(s) and ${report.sessions.lost} session(s) would be lost, `
        + `${report.users.nonUuidIdsAfter} user id(s) would not be UUIDs`,
    };
    report.verdict = `WOULD FAIL: ${report.error.message}. Nothing was changed.`;
  } else {
    report.verdict = `WOULD SUCCEED: ${report.wouldApply.length} migration(s) apply cleanly. Nothing was changed; `
      + 'run `npm run db:migrate` to apply them.';
  }
  return report;
}

const NOTE_ORDER = [
  'user_ids_unified', 'user_id_conflict', 'user_adopted_by_email', 'user_id_minted', 'profile_created',
  'duplicate_email_letter_case', 'duplicate_profile_email',
  'admin_role_granted', 'admin_password_replaced', 'admin_user_created', 'admin_not_carried_over', 'role_normalised',
  'orphaned_sessions_deleted', 'orphaned_accounts_deleted',
  'rows_moved_to_canonical_id', 'rows_not_moved_to_canonical_id', 'user_id_column_rewritten',
  'profiles_without_user', 'rows_without_user',
];

function noteRank(kind) {
  const index = NOTE_ORDER.indexOf(kind);
  return index === -1 ? NOTE_ORDER.length : index;
}

/** The report as text for a terminal. */
export function formatReport(report, { database } = {}) {
  const lines = [];
  const add = (line = '') => lines.push(line);
  add(`Rehearsal of the schema upgrade${database ? ` for ${database}` : ''}`);
  add('(every change below was rolled back; the database is as it was)');
  add();

  add(`Already applied: ${report.alreadyApplied.length ? report.alreadyApplied.join(', ') : 'none'}`);
  add(`Pending:         ${report.pending.length ? report.pending.join(', ') : 'none'}`);
  if (report.error?.migration) add(`Fails in:        ${report.error.migration}`);
  add();

  if (report.tables.length) {
    const changed = report.tables.filter((t) => t.before !== t.after);
    const width = Math.max(5, ...changed.map((t) => t.table.length));
    add(`Row counts (${report.tables.length} tables, ${changed.length} differ):`);
    if (changed.length) {
      add(`  ${'table'.padEnd(width)}  ${'before'.padStart(10)}  ${'after'.padStart(10)}`);
      for (const t of changed) {
        const before = t.before === null ? '(new)' : String(t.before);
        const after = t.after === null ? '(gone)' : String(t.after);
        add(`  ${t.table.padEnd(width)}  ${before.padStart(10)}  ${after.padStart(10)}`);
      }
    }
    const kept = report.tables.filter((t) => t.before !== null && t.before === t.after && t.before > 0);
    add(`  unchanged: ${kept.length ? kept.map((t) => `${t.table} (${t.before})`).join(', ') : 'none with rows'}`);
    add();
  }

  if (report.users) {
    const { users, sessions, admins } = report;
    add('Users:');
    add(`  ${users.before} before, ${users.after} after`);
    add(`  ${users.reidentified} get a new id (their data and sessions follow)`);
    add(`  ${users.alreadyCanonical} already have their final id`);
    if (users.created.length) add(`  ${users.created.length} created: ${users.created.join(', ')}`);
    if (users.missing) add(`  !! ${users.missing} would no longer exist`);
    add('Sessions:');
    add(`  ${sessions.before} before, ${sessions.after} after`);
    add(`  ${sessions.preserved} stay signed in as the same person (${sessions.repointed} of them re-pointed to a new id)`);
    if (sessions.removedOrphaned) add(`  ${sessions.removedOrphaned} removed because their user does not exist`);
    if (sessions.endedForAdminPassword) {
      add(`  ${sessions.endedForAdminPassword} ended because the account switches to its admin-dashboard password (listed below)`);
    }
    if (sessions.lost) add(`  !! ${sessions.lost} would be lost or change owner`);
    add(`Admins after the upgrade (role = 'admin'): ${admins.after.length ? admins.after.join(', ') : 'none'}`);
    const gained = admins.after.filter((email) => !admins.before.includes(email));
    if (gained.length) add(`  newly admin: ${gained.join(', ')}`);
    add();
    if (report.adminPasswordsReplaced.length) {
      add('Admin accounts that switch to their admin-dashboard password');
      add('(matched by an e-mail address that was never verified: the previous password stops');
      add(' working and the account is signed out once):');
      for (const account of report.adminPasswordsReplaced) {
        const others = account.otherSignInMethods.length ? `, also signs in with ${account.otherSignInMethods.join(', ')}` : '';
        add(`  ${account.email}  (user id ${account.userId}, ${account.sessionsEnded} session(s) ended${others})`);
      }
      add();
    }
  }

  if (report.notes.length) {
    add(`Notes the upgrade would write to migration_notes (${report.notes.length}):`);
    const sorted = [...report.notes].sort((a, b) => noteRank(a.kind) - noteRank(b.kind));
    for (const note of sorted) add(`  ${note.kind}  ${JSON.stringify(note.detail)}`);
    add();
  } else if (report.ok && !report.wouldChangeNothing) {
    add('Notes the upgrade would write to migration_notes: none');
    add();
  }

  if (report.rowsWithoutUser.length) {
    add('Rows whose owner has no sign-in account (kept as they are):');
    for (const row of report.rowsWithoutUser) add(`  ${row.table}.${row.column}: ${row.rows}`);
    add();
  }

  add(report.verdict);
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2), out = console) {
  const options = parseArgs(argv, { flags: ['json', 'help'] });
  if (options.help) {
    out.log('Usage: npm run db:rehearse -- [--url <postgres url>] [--json]');
    return EXIT_OK;
  }
  const fail = (code, message) => {
    if (options.json) out.log(JSON.stringify({ ok: false, error: { migration: null, message }, verdict: message }, null, 2));
    else out.error(message);
    return code;
  };

  const url = resolveDatabaseUrl(options);
  if (!url) return fail(EXIT_CANNOT_CONNECT, 'CANNOT CONNECT: set DATABASE_URL or pass --url <postgres url>.');

  const { client, error: connectError } = await connect(url);
  if (connectError) {
    return fail(EXIT_CANNOT_CONNECT, `CANNOT CONNECT to ${describeDatabase(url)}: ${connectError.message}`);
  }

  try {
    const report = await rehearse({ client, dir: typeof options.dir === 'string' ? options.dir : undefined });
    out.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report, { database: describeDatabase(url) }));
    return report.ok ? EXIT_OK : EXIT_FAILED;
  } catch (error) {
    return fail(EXIT_FAILED, `WOULD FAIL: the rehearsal itself could not run: ${error.message}`);
  } finally {
    await client.end().catch(() => {});
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
