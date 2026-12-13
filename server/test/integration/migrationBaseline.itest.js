/**
 * The schema on a brand-new database: every migration applies to an empty
 * PostgreSQL database, is recorded, and leaves the tables and functions the
 * server uses. Running the runner again applies nothing.
 */
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';
import { listMigrations, migrate } from '../../db/migrate.js';

// The tables account deletion walks through, read from the service itself so
// this test follows it.
const deletionSource = fs.readFileSync(new URL('../../services/accountDeletion.service.js', import.meta.url), 'utf8');
const OWNED_TABLES = [...deletionSource.match(/const OWNED_TABLES = \[([\s\S]*?)\];/)[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

// function → names of its input parameters, in order (the server calls them by name).
const FUNCTIONS = {
  award_xp: ['p_user_id', 'p_amount', 'p_reason', 'p_source_type', 'p_source_id', 'p_metadata'],
  calculate_user_streak: ['p_user_id'],
  check_and_increment_usage: ['p_user_id', 'p_feature', 'p_period', 'p_limit', 'p_today', 'p_week_start'],
  complete_flashcard_session: ['p_user_id', 'p_deck_id', 'p_card_ids', 'p_correct_answers', 'p_start_time', 'p_end_time', 'p_completion_id', 'p_session_data'],
  finalize_feature_usage: ['p_operation_id'],
  generate_share_id: [],
  get_app_setting: ['p_key'],
  get_chat_file_chunks: ['p_file_ids', 'p_chunk_limit', 'p_user_id'],
  get_conversation_messages: ['p_conversation_id', 'p_user_id', 'p_limit'],
  get_file_chunk_counts: ['p_file_ids'],
  get_moderation_stats: ['p_days'],
  get_share_report_count: ['p_share_id'],
  get_user_chat_sessions: ['p_user_id', 'p_limit', 'p_offset'],
  get_user_notification_stats: ['p_user_id'],
  get_user_quizzes: ['p_user_id'],
  get_user_stats: ['p_user_id'],
  get_viral_event_stats: ['p_days'],
  increment_share_import: ['p_share_id'],
  increment_share_view: ['p_share_id'],
  release_feature_usage: ['p_operation_id'],
  reserve_feature_usage: ['p_operation_id', 'p_user_id', 'p_feature', 'p_period', 'p_limit', 'p_today', 'p_week_start'],
  update_updated_at_column: [],
  update_user_daily_stats: ['p_user_id'],
  xp_level_for: ['p_total_xp'],
};

const SIGN_IN_COLUMNS = {
  user: ['id', 'name', 'email', 'emailVerified', 'image', 'createdAt', 'updatedAt', 'role', 'uid'],
  session: ['id', 'expiresAt', 'token', 'createdAt', 'updatedAt', 'ipAddress', 'userAgent', 'userId'],
  account: ['id', 'accountId', 'providerId', 'userId', 'accessToken', 'refreshToken', 'idToken',
    'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'scope', 'password', 'createdAt', 'updatedAt'],
  verification: ['id', 'identifier', 'value', 'expiresAt', 'createdAt', 'updatedAt'],
};

let database;
let pool;
let firstRun;
let files;

async function columnsOf(table) {
  const { rows } = await pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [table]);
  return rows.map((r) => r.column_name);
}

beforeAll(async () => {
  database = await createTestDatabase({ migrated: false });
  pool = database.pool;
  files = (await listMigrations()).map((m) => m.name);
  firstRun = await migrate({ connectionString: database.url });
});

afterAll(async () => { await database?.drop(); });

describe('migrations on an empty database', () => {
  it('applies every file in order and records it', async () => {
    expect(files.slice(0, 2)).toEqual(['0001_baseline.sql', '0002_unified_user_ids.sql']);
    expect(firstRun.applied).toEqual(files);
    const { rows } = await pool.query('SELECT name, checksum FROM schema_migrations ORDER BY name');
    expect(rows.map((r) => r.name)).toEqual(files);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(true);
  });

  it('applies nothing the second time', async () => {
    const second = await migrate({ connectionString: database.url });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(files);
  });

  it('has every table that account deletion clears, each with a user_id', async () => {
    expect(OWNED_TABLES.length).toBeGreaterThan(20);
    for (const table of OWNED_TABLES) {
      expect(await columnsOf(table), table).toContain('user_id');
    }
    expect(await columnsOf('files')).toEqual(expect.arrayContaining(['id', 'path', 'user_id']));
    expect(await columnsOf('content_reports')).toContain('reporter_id');
    expect(await columnsOf('share_tracking')).toEqual(expect.arrayContaining(['sender_id', 'recipient_email']));
    expect(await columnsOf('user_blocklist')).toEqual(expect.arrayContaining(['user_id', 'blocked_user_id']));
    expect(await columnsOf('spam_confirmations')).toEqual(expect.arrayContaining(['recipient_id', 'sender_id']));
  });

  it('has the sign-in tables with the columns the sign-in library expects', async () => {
    for (const [table, columns] of Object.entries(SIGN_IN_COLUMNS)) {
      expect(await columnsOf(table), table).toEqual(expect.arrayContaining(columns));
    }
  });

  it('has every function, with the parameter names the server passes', async () => {
    // Input parameters come first in proargnames; the rest are result columns.
    const { rows } = await pool.query(`
      SELECT p.proname AS name, COALESCE(p.proargnames[1:p.pronargs], '{}') AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' ORDER BY 1`);
    const actual = Object.fromEntries(rows.map((r) => [r.name, r.args]));
    for (const [name, args] of Object.entries(FUNCTIONS)) {
      expect(actual[name], name).toEqual(args);
    }
    // no function exists in two versions
    expect(rows.length).toBe(new Set(rows.map((r) => r.name)).size);
  });

  it('carries nothing host-specific: no row-level security, no policies, no privileged functions, no old tables', async () => {
    const one = async (text) => (await pool.query(text)).rows[0].n;
    expect(await one('SELECT count(*)::int AS n FROM pg_policies')).toBe(0);
    expect(await one(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'public' AND c.relrowsecurity`)).toBe(0);
    expect(await one(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                      WHERE n.nspname = 'public' AND p.prosecdef`)).toBe(0);
    expect(await one(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'auth'`)).toBe(0);
    for (const table of ['users', 'auth_id_mapping', 'admin_users', 'legacy_users', 'legacy_auth_id_mapping', 'legacy_admin_users']) {
      expect((await pool.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t, table).toBeNull();
    }
  });

  it('has nothing to report: no notes, every foreign key validated', async () => {
    expect((await pool.query('SELECT kind, detail FROM migration_notes')).rows).toEqual([]);
    const { rows } = await pool.query(`
      SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'public' AND NOT convalidated`);
    expect(rows).toEqual([]);
  });

  it('ties a profile to its user and every user-owned row to a profile', async () => {
    const { rows } = await pool.query(`
      SELECT c.conrelid::regclass::text AS tbl, a.attname AS col, c.confrelid::regclass::text AS target, c.confdeltype::text AS on_delete
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`);
    const fk = (tbl, col) => rows.find((r) => r.tbl === tbl && r.col === col);
    expect(fk('profiles', 'id')).toMatchObject({ target: '"user"', on_delete: 'c' });
    expect(fk('session', 'userId')).toMatchObject({ target: '"user"', on_delete: 'c' });
    expect(fk('account', 'userId')).toMatchObject({ target: '"user"', on_delete: 'c' });
    for (const table of [...OWNED_TABLES, 'files']) {
      expect(fk(table, 'user_id'), table).toMatchObject({ target: 'profiles' });
    }
  });

  it('only accepts canonical UUIDs as user ids and the two known roles', async () => {
    await expect(pool.query(`INSERT INTO "user" (id, name, email) VALUES ('not-a-uuid', 'x', 'x@example.com')`))
      .rejects.toMatchObject({ code: '22P02' });
    await expect(pool.query(`INSERT INTO "user" (id, name, email) VALUES ('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', 'x', 'x@example.com')`))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO "user" (name, email, role) VALUES ('x', 'x@example.com', 'owner')`))
      .rejects.toMatchObject({ code: '23514' });
    const { rows } = await pool.query(`INSERT INTO "user" (name, email) VALUES ('x', 'x@example.com') RETURNING id, uid::text AS uid, role`);
    expect(rows[0].id).toBe(rows[0].uid);
    expect(rows[0].role).toBe('user');
    await pool.query('DELETE FROM "user" WHERE id = $1', [rows[0].id]);
  });

  it('removes a profile and its study data when the user is deleted', async () => {
    const { rows: [user] } = await pool.query(`INSERT INTO "user" (name, email) VALUES ('gone', 'gone@example.com') RETURNING id`);
    await pool.query('INSERT INTO profiles (id, email) VALUES ($1, $2)', [user.id, 'gone@example.com']);
    await pool.query(`INSERT INTO quizzes (user_id, title) VALUES ($1, 'q')`, [user.id]);
    await pool.query('DELETE FROM "user" WHERE id = $1', [user.id]);
    expect((await pool.query('SELECT count(*)::int AS n FROM profiles WHERE id = $1', [user.id])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM quizzes WHERE user_id = $1', [user.id])).rows[0].n).toBe(0);
  });
});
