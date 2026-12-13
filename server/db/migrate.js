/**
 * Plain-PostgreSQL migration runner.
 *
 * Migrations are the `*.sql` files in `server/db/migrations`, applied in
 * lexical order (`0001_name.sql`, `0002_name.sql`, …). Each file runs in its
 * own transaction and is recorded in `schema_migrations`, so running the
 * runner again is a no-op. Files must be written to be idempotent as well
 * (`IF NOT EXISTS`, guarded `DO` blocks): a database restored from an older
 * host may already contain part of what a file creates.
 *
 * `dryRun: true` applies every pending file inside ONE transaction and rolls
 * it back, which is what `npm run db:rehearse` uses to preview an upgrade
 * without changing anything.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

// Arbitrary constant: serialises concurrent runners (two deploys starting at once).
const MIGRATION_LOCK_KEY = 727274001;

export async function listMigrations(dir = MIGRATIONS_DIR) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const files = names.filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  return Promise.all(
    files.map(async (name) => {
      const sql = await fs.readFile(path.join(dir, name), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
      return { name, sql, checksum };
    }),
  );
}

async function ensureLedger(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

/**
 * @param {object} options
 * @param {string} [options.connectionString]
 * @param {import('pg').Client | import('pg').PoolClient} [options.client]  use an existing connection instead
 * @param {string} [options.dir]
 * @param {boolean} [options.dryRun]  apply everything in one transaction, then roll back
 * @param {(message: string) => void} [options.log]
 * @param {(client: import('pg').ClientBase, phase: 'before' | 'after') => Promise<void>} [options.inspect]
 *        called inside the dry-run transaction before and after the pending files run
 * @returns {Promise<{ applied: string[], skipped: string[], dryRun: boolean }>}
 */
export async function migrate({
  connectionString,
  client: providedClient,
  dir = MIGRATIONS_DIR,
  dryRun = false,
  log = () => {},
  inspect,
} = {}) {
  const ownsClient = !providedClient;
  const client = providedClient ?? new pg.Client({ connectionString });
  if (ownsClient) await client.connect();

  const applied = [];
  const skipped = [];
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    locked = true;

    const migrations = await listMigrations(dir);

    if (dryRun) await client.query('BEGIN');
    try {
      await ensureLedger(client);
      const { rows } = await client.query('SELECT name, checksum FROM schema_migrations');
      const done = new Map(rows.map((row) => [row.name, row.checksum]));
      if (dryRun && inspect) await inspect(client, 'before');

      for (const migration of migrations) {
        if (done.has(migration.name)) {
          if (done.get(migration.name) !== migration.checksum) {
            log(`! ${migration.name} was changed after it was applied (checksum differs); not re-running`);
          }
          skipped.push(migration.name);
          continue;
        }
        log(`${dryRun ? 'would apply' : 'applying'} ${migration.name}`);
        if (!dryRun) await client.query('BEGIN');
        try {
          await client.query(migration.sql);
          await client.query(
            'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
            [migration.name, migration.checksum],
          );
          if (!dryRun) await client.query('COMMIT');
        } catch (error) {
          if (!dryRun) await client.query('ROLLBACK');
          error.message = `Migration ${migration.name} failed: ${error.message}`;
          error.migration = migration.name;
          throw error;
        }
        applied.push(migration.name);
      }

      if (dryRun && inspect) await inspect(client, 'after');
    } finally {
      if (dryRun) await client.query('ROLLBACK').catch(() => {});
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    if (ownsClient) await client.end().catch(() => {});
  }

  return { applied, skipped, dryRun };
}
