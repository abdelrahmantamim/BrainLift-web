import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';

describe('integration harness', () => {
  let db;
  beforeAll(async () => { db = await createTestDatabase(); });
  afterAll(async () => { await db?.drop(); });

  it('runs against a real PostgreSQL server', async () => {
    const { rows } = await db.pool.query('select current_setting(\'server_version_num\')::int as v, gen_random_uuid() as id');
    expect(rows[0].v).toBeGreaterThanOrEqual(140000);
    expect(rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('gives each test file a migrated database with a migration ledger', async () => {
    const { rows } = await db.pool.query("select to_regclass('public.schema_migrations') is not null as present");
    expect(rows[0].present).toBe(true);
  });
});
