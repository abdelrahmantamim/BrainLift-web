/**
 * The rehearsal when things go wrong: a migration that would fail is reported
 * by name with exit code 1 and the database is left exactly as it was; a
 * database that cannot be reached is exit code 2.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';
import { buildLegacyDatabase, runScript, snapshotDatabase } from '../helpers/legacyFixture.js';
import { MIGRATIONS_DIR } from '../../db/migrate.js';
import { rehearse } from '../../scripts/db-rehearse.js';

describe('rehearsing an upgrade that would fail', () => {
  let database;
  let before;

  beforeAll(async () => {
    database = await createTestDatabase({ migrated: false });
    // A foreign key from another schema onto "user"(id): the id migration
    // cannot carry it over, so the upgrade stops in 0002.
    await buildLegacyDatabase(database.pool, { blockIdRewrite: true });
    before = await snapshotDatabase(database.pool);
  });
  afterAll(async () => { await database?.drop(); });

  it('exits 1, names the failing file and the error, and changes nothing', async () => {
    const result = await runScript('db-rehearse.js', ['--url', database.url]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Fails in:        0002_unified_user_ids.sql');
    expect(result.stdout).toMatch(/WOULD FAIL: Migration 0002_unified_user_ids\.sql failed: .*signins_user_id_fkey.*Nothing was changed\./);
    expect(result.stdout).not.toMatch(/WOULD SUCCEED/);
    // a failed rehearsal announces no password hand-over: nothing of the kind would happen
    expect(result.stdout).not.toContain('Admin accounts that switch to their admin-dashboard password');
    expect(await snapshotDatabase(database.pool)).toEqual(before);
  });

  it('reports the same as JSON', async () => {
    const result = await runScript('db-rehearse.js', ['--url', database.url, '--json']);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.ok).toBe(false);
    expect(report.error.migration).toBe('0002_unified_user_ids.sql');
    expect(report.error.message).toMatch(/signins_user_id_fkey/);
    expect(report.pending.slice(0, 2)).toEqual(['0001_baseline.sql', '0002_unified_user_ids.sql']);
    expect(report.wouldApply).toEqual([]);
    expect(report.adminPasswordsReplaced).toEqual([]);
    expect(await snapshotDatabase(database.pool)).toEqual(before);
  });

  it('keeps nothing of the failing file when the real migration is attempted', async () => {
    const result = await runScript('db-migrate.js', ['--url', database.url]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Migration 0002_unified_user_ids\.sql failed/);
    expect(result.stderr).toMatch(/Nothing from 0002_unified_user_ids\.sql was kept/);
    const { rows } = await database.pool.query('SELECT name FROM schema_migrations ORDER BY name');
    expect(rows.map((r) => r.name)).toEqual(['0001_baseline.sql']);
    // ids, the mapping and the sessions are as they were
    // (0001 may have added columns; every value that was there is unchanged)
    const now = await snapshotDatabase(database.pool);
    for (const table of ['public.user', 'public.session', 'public.account', 'public.auth_id_mapping', 'public.users', 'public.admin_users']) {
      const rows = new Map(now.data[table].map((row) => JSON.parse(row)).map((row) => [row.id ?? row.better_auth_id, row]));
      expect(rows.size, table).toBe(before.data[table].length);
      for (const row of before.data[table].map((text) => JSON.parse(text))) {
        expect(rows.get(row.id ?? row.better_auth_id), table).toMatchObject(row);
      }
    }
    // in particular the account listed in admin_users under an unverified address keeps
    // its own password, its two sessions and its role: the hand-over is all or nothing
    const { rows: dave } = await database.pool.query(
      `SELECT u.role, a.password, (SELECT count(*)::int FROM session s WHERE s."userId" = u.id) AS sessions
       FROM "user" u JOIN account a ON a."userId" = u.id WHERE u.email = 'dave@example.com'`);
    expect(dave).toEqual([{ role: 'user', password: 'scrypt-hash-of-dave', sessions: 2 }]);
    expect((await database.pool.query(`SELECT to_regclass('public.admin_users') AS t`)).rows[0].t).toBe('admin_users');
    // and the rehearsal still reports the same obstacle
    const again = await runScript('db-rehearse.js', ['--url', database.url]);
    expect(again.code).toBe(1);
    expect(again.stdout).toContain('Already applied: 0001_baseline.sql');
    expect(again.stdout).toContain('Fails in:        0002_unified_user_ids.sql');
  });
});

describe('rehearsing a migration file that is broken', () => {
  let database;
  let dir;

  beforeAll(async () => {
    database = await createTestDatabase({ migrated: false });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainlift-migrations-'));
    fs.copyFileSync(path.join(MIGRATIONS_DIR, '0001_baseline.sql'), path.join(dir, '0001_baseline.sql'));
    fs.writeFileSync(path.join(dir, '0002_good.sql'), 'CREATE TABLE IF NOT EXISTS rehearsal_probe (id integer PRIMARY KEY);\nINSERT INTO rehearsal_probe VALUES (1) ON CONFLICT DO NOTHING;\n');
    fs.writeFileSync(path.join(dir, '0003_broken.sql'), 'INSERT INTO rehearsal_probe VALUES (2);\nALTER TABLE rehearsal_probe ADD COLUMN broken integer NOT NULL;\n');
    fs.writeFileSync(path.join(dir, '0004_never_reached.sql'), 'CREATE TABLE never_reached (id integer);\n');
  });
  afterAll(async () => {
    await database?.drop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stops at the broken file, exits 1 and leaves an empty database empty', async () => {
    const before = await snapshotDatabase(database.pool);
    const result = await runScript('db-rehearse.js', ['--url', database.url, '--dir', dir]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Pending:         0001_baseline.sql, 0002_good.sql, 0003_broken.sql, 0004_never_reached.sql');
    expect(result.stdout).toContain('Fails in:        0003_broken.sql');
    expect(result.stdout).toMatch(/WOULD FAIL: Migration 0003_broken\.sql failed: column "broken" of relation "rehearsal_probe" contains null values/);
    const after = await snapshotDatabase(database.pool);
    expect(after).toEqual(before);
    expect(Object.keys(after.data)).toEqual([]);
  });

  it('gives the same answer through the function the script uses', async () => {
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      const report = await rehearse({ client, dir });
      expect(report).toMatchObject({ ok: false, wouldApply: [], error: { migration: '0003_broken.sql' } });
      // the connection is usable afterwards and holds no open transaction
      expect((await client.query('SELECT txid_current_if_assigned() AS tx')).rows[0].tx).toBeNull();
    } finally {
      await client.end();
    }
  });
});

describe('a database that cannot be reached', () => {
  let closedPort;

  beforeAll(async () => {
    // a port nothing listens on
    closedPort = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
  });

  it.each(['db-rehearse.js', 'db-migrate.js'])('%s exits 2 and says so without printing the password', async (script) => {
    const result = await runScript(script, ['--url', `postgresql://someone:s3cret-value@127.0.0.1:${closedPort}/nowhere`]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(new RegExp(`cannot connect to nowhere on 127\\.0\\.0\\.1:${closedPort}`, 'i'));
    expect(result.stdout + result.stderr).not.toContain('s3cret-value');
  });

  it('grant-admin.js exits 2 as well', async () => {
    const result = await runScript('grant-admin.js', ['grant', 'someone@example.com', '--url', `postgresql://someone:s3cret-value@127.0.0.1:${closedPort}/nowhere`]);
    expect(result.code).toBe(2);
    expect(result.stdout + result.stderr).not.toContain('s3cret-value');
  });

  it('exits 2 with --json too, as a JSON object', async () => {
    const result = await runScript('db-rehearse.js', ['--json', '--url', `postgresql://someone:s3cret-value@127.0.0.1:${closedPort}/nowhere`]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
  });
});
