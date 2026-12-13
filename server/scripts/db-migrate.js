#!/usr/bin/env node
/**
 * Apply pending schema migrations (server/db/migrations) to a PostgreSQL database.
 *
 *   npm run db:migrate                      uses DATABASE_URL (environment or server/.env)
 *   npm run db:migrate -- --url <url>       a specific database
 *   npm run db:migrate -- --status          only list applied / pending files
 *
 * Each file runs in its own transaction and is recorded in schema_migrations,
 * so running this again applies nothing. Preview an upgrade first with
 * `npm run db:rehearse`.
 *
 * Exit code: 0 done (or nothing to do), 1 a migration failed (nothing of that
 * file was kept), 2 could not connect.
 */
import { listMigrations, migrate } from '../db/migrate.js';
import {
  EXIT_CANNOT_CONNECT, EXIT_FAILED, EXIT_OK,
  connect, describeDatabase, isMain, parseArgs, resolveDatabaseUrl,
} from './lib/cli.js';

/** Which migration files are recorded as applied and which are not. Read-only. */
export async function migrationStatus(client, { dir } = {}) {
  const migrations = await listMigrations(dir);
  const { rows: [{ present }] } = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  const done = new Map();
  if (present) {
    const { rows } = await client.query('SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name');
    for (const row of rows) done.set(row.name, row);
  }
  return {
    applied: migrations.filter((m) => done.has(m.name)).map((m) => ({
      name: m.name,
      appliedAt: done.get(m.name).applied_at,
      changedSinceApplied: done.get(m.name).checksum !== m.checksum,
    })),
    pending: migrations.filter((m) => !done.has(m.name)).map((m) => m.name),
  };
}

export async function main(argv = process.argv.slice(2), out = console) {
  const options = parseArgs(argv, { flags: ['status', 'help'] });
  if (options.help) {
    out.log('Usage: npm run db:migrate -- [--url <postgres url>] [--status]');
    return EXIT_OK;
  }
  const url = resolveDatabaseUrl(options);
  if (!url) {
    out.error('No database: set DATABASE_URL or pass --url <postgres url>.');
    return EXIT_CANNOT_CONNECT;
  }
  const dir = typeof options.dir === 'string' ? options.dir : undefined;

  const { client, error: connectError } = await connect(url);
  if (connectError) {
    out.error(`Cannot connect to ${describeDatabase(url)}: ${connectError.message}`);
    return EXIT_CANNOT_CONNECT;
  }

  try {
    out.log(`Database: ${describeDatabase(url)}`);
    const before = await migrationStatus(client, { dir });
    if (options.status) {
      for (const m of before.applied) {
        out.log(`  applied  ${m.name}${m.changedSinceApplied ? '   (file changed since it was applied)' : ''}`);
      }
      for (const name of before.pending) out.log(`  pending  ${name}`);
      out.log(before.pending.length ? `${before.pending.length} pending.` : 'Up to date.');
      return EXIT_OK;
    }
    if (before.pending.length === 0) {
      out.log(`Up to date: all ${before.applied.length} migration(s) are already applied.`);
      return EXIT_OK;
    }

    const result = await migrate({ client, dir, log: (message) => out.log(`  ${message}`) });
    out.log(`Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`);

    const { rows: [{ present }] } = await client.query("SELECT to_regclass('public.migration_notes') IS NOT NULL AS present");
    if (present) {
      const { rows } = await client.query('SELECT kind, count(*)::int AS n FROM migration_notes GROUP BY kind ORDER BY kind');
      if (rows.length) {
        out.log('Notes recorded in migration_notes (SELECT kind, detail FROM migration_notes ORDER BY created_at):');
        for (const row of rows) out.log(`  ${String(row.n).padStart(5)}  ${row.kind}`);
      }
    }
    return EXIT_OK;
  } catch (error) {
    out.error(error.migration
      ? `${error.message}\nNothing from ${error.migration} was kept; earlier files listed above stay applied.`
      : `Migration run failed: ${error.message}`);
    return EXIT_FAILED;
  } finally {
    await client.end().catch(() => {});
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
