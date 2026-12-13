import { describe, expect, it } from 'vitest';
import { createDb } from '../db/queryBuilder.js';
import { DbQueryError, DbUnavailableError, isTransientDbError, toDbError } from '../db/errors.js';

// No database here: a recording runner shows exactly what would be sent.
function recorder(respond = () => ({ rows: [{ data: [], total: '0' }], rowCount: 0 })) {
  const calls = [];
  const db = createDb(async (text, values) => {
    calls.push({ text, values: values ?? [] });
    return respond(text, values);
  });
  return { db, calls, last: () => calls[calls.length - 1] };
}

const HOSTILE = "x'; DROP TABLE profiles; --";

describe('query builder — what reaches the database', () => {
  it('binds every filter value and quotes every identifier', async () => {
    const { db, last } = recorder();
    await db.from('profiles').select('id, email').eq('email', HOSTILE).ilike('full_name', `%${HOSTILE}%`)
      .in('id', [HOSTILE, 'b']).gte('created_at', HOSTILE).order('created_at', { ascending: false }).range(10, 19);
    const { text, values } = last();
    expect(text).not.toContain('DROP TABLE');
    expect(values).toEqual([HOSTILE, `%${HOSTILE}%`, [HOSTILE, 'b'], HOSTILE]);
    expect(text).toContain('FROM "public"."profiles"');
    expect(text).toContain('"profiles"."email" = $1');
    expect(text).toContain('"profiles"."full_name" ILIKE $2');
    expect(text).toContain('"profiles"."id" = ANY($3)');
    expect(text).toContain('ORDER BY "profiles"."created_at" DESC');
    expect(text).toContain('LIMIT 10 OFFSET 10');
  });

  it('parses or() strings into bound conditions', async () => {
    const { db, last } = recorder();
    await db.from('profiles').select('*').or(`email.ilike.%${HOSTILE}%,full_name.eq."a,b",and(id.in.(1,2),bio.is.null)`);
    const { text, values } = last();
    expect(text).not.toContain('DROP TABLE');
    expect(text).toContain('("profiles"."email" ILIKE $1 OR "profiles"."full_name" = $2 OR ("profiles"."id" = ANY($3) AND "profiles"."bio" IS NULL))');
    expect(values).toEqual([`%${HOSTILE}%`, 'a,b', ['1', '2']]);
  });

  it('sends written rows as one JSON parameter', async () => {
    const { db, last } = recorder();
    await db.from('notes').insert([{ title: HOSTILE, meta: { a: [1, 2] } }, { title: 't2', skipped: undefined }]);
    let { text, values } = last();
    expect(text).toBe('INSERT INTO "public"."notes" ("title", "meta") SELECT "title", "meta" FROM json_populate_recordset(NULL::"public"."notes", $1::json)');
    expect(JSON.parse(values[0])).toEqual([{ title: HOSTILE, meta: { a: [1, 2] } }, { title: 't2' }]);

    await db.from('notes').update({ title: HOSTILE }).eq('id', 7);
    ({ text, values } = last());
    expect(text).toBe('UPDATE "public"."notes" SET "title" = pgrst_body."title" FROM (SELECT * FROM json_populate_record(NULL::"public"."notes", $2::json)) AS pgrst_body WHERE "notes"."id" = $1');
    expect(values).toEqual([7, JSON.stringify({ title: HOSTILE })]);

    await db.from('notes').upsert({ id: 1, title: 'x' }, { onConflict: 'id' });
    expect(last().text).toContain('ON CONFLICT ("id") DO UPDATE SET "id" = EXCLUDED."id", "title" = EXCLUDED."title"');
    await db.from('notes').upsert({ id: 1 }, { onConflict: 'id', ignoreDuplicates: true });
    expect(last().text).toContain('ON CONFLICT ("id") DO NOTHING');
  });

  it('never runs a statement for a request it cannot express safely', async () => {
    const { db, calls } = recorder();
    const attempts = [
      db.from('a; DROP TABLE b').select('*'),
      db.from('notes').select('x; DROP TABLE b'),
      db.from('notes').select('*').eq('x" OR 1=1 --', 1),
      db.from('notes').select('*').order('x; --'),
      db.from('notes').select('*').limit('5; --'),
      db.from('notes').select('*').or('x'),
      db.from('notes').select('*').filter('x', 'union', 1),
      db.from('notes').insert({ 'a"b': 1 }),
      db.from('notes').update({ a: 1 }),
      db.from('notes').delete(),
      db.from('notes').upsert({ a: 1 }, { onConflict: 'a); DROP TABLE b; --' }),
    ];
    for (const attempt of attempts) {
      const { data, error } = await attempt;
      expect(data).toBeNull();
      expect(error).toBeInstanceOf(DbQueryError);
    }
    expect(calls).toEqual([]);
  });

  it('refuses unfiltered update and delete', async () => {
    const { db } = recorder();
    expect((await db.from('notes').update({ a: 1 })).error.code).toBe('21000');
    expect((await db.from('notes').delete()).error.code).toBe('21000');
  });

  it('shapes results: list, count, single, maybeSingle', async () => {
    const two = recorder(() => ({ rows: [{ data: [{ id: 1 }, { id: 2 }], total: '2' }] }));
    expect(await two.db.from('t').select('*', { count: 'exact' })).toMatchObject({ data: [{ id: 1 }, { id: 2 }], error: null, count: 2, status: 200 });
    expect((await two.db.from('t').select('*').single()).error.code).toBe('PGRST116');
    expect((await two.db.from('t').select('*').maybeSingle()).error.code).toBe('PGRST116');
    const none = recorder(() => ({ rows: [{ data: [] }] }));
    expect((await none.db.from('t').select('*').single()).error).toMatchObject({ code: 'PGRST116', details: 'The result contains 0 rows' });
    expect(await none.db.from('t').select('*').maybeSingle()).toMatchObject({ data: null, error: null });
    const one = recorder(() => ({ rows: [{ data: [{ id: 9 }] }] }));
    expect((await one.db.from('t').select('*').single()).data).toEqual({ id: 9 });
    const head = recorder(() => ({ rows: [{ total: '41' }] }));
    expect(await head.db.from('t').select('*', { count: 'exact', head: true })).toMatchObject({ data: null, count: 41 });
  });

  it('maps driver errors: SQLSTATE stays, outages become SERVICE_UNAVAILABLE', async () => {
    const failing = (error) => createDb(async () => { throw toDbError(error); });
    const unique = await failing(Object.assign(new Error('duplicate key value'), { code: '23505', detail: 'Key (id)=(1) already exists.' })).from('t').insert({ id: 1 });
    expect(unique.error).toMatchObject({ code: '23505', message: 'duplicate key value', details: 'Key (id)=(1) already exists.', hint: null });
    expect(unique.status).toBe(409);
    expect(unique.error.status).toBeUndefined();

    for (const cause of [
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
      new Error('Connection terminated unexpectedly'),
      Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      Object.assign(new Error('the database system is starting up'), { code: '57P03' }),
      new Error('timeout exceeded when trying to connect'),
      Object.assign(new AggregateError([Object.assign(new Error('x'), { code: 'ECONNREFUSED' })]), {}),
    ]) {
      const result = await failing(cause).from('t').select('*').single();
      expect(result.data).toBeNull();
      expect(result.status).toBe(503);
      expect(result.error).toBeInstanceOf(DbUnavailableError);
      expect(result.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true, details: null, hint: null });
    }
  });

  it('uses savepoints only for a transaction-bound helper', async () => {
    const calls = [];
    const tx = createDb(async (text) => { calls.push(text); return { rows: [{ data: [] }] }; }, { savepoints: true });
    await tx.from('t').select('*');
    expect(calls[0]).toBe('SAVEPOINT pgrst_statement');
    expect(calls[2]).toBe('RELEASE SAVEPOINT pgrst_statement');

    const failed = [];
    const broken = createDb(async (text) => {
      failed.push(text);
      if (text.startsWith('WITH')) throw Object.assign(new Error('boom'), { code: '22P02' });
      return { rows: [] };
    }, { savepoints: true });
    const result = await broken.from('t').select('*');
    expect(result.error.code).toBe('22P02');
    expect(failed).toContain('ROLLBACK TO SAVEPOINT pgrst_statement');
  });

  it('has no storage or auth surface', () => {
    const { db } = recorder();
    expect(() => db.storage).toThrow(/server\/storage/);
    expect(() => db.auth).toThrow();
    expect(Object.keys(db)).not.toContain('storage');
  });
});

describe('transient error detection', () => {
  it('recognises connection-level failures and nothing else', () => {
    expect(isTransientDbError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('x'), { code: '08006' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('too many clients'), { code: '53300' }))).toBe(true);
    expect(isTransientDbError(new Error('outer', { cause: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }))).toBe(true);
    expect(isTransientDbError(new DbUnavailableError())).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('x'), { code: '23505' }))).toBe(false);
    expect(isTransientDbError(Object.assign(new Error('x'), { code: 'PGRST116' }))).toBe(false);
    expect(isTransientDbError(new TypeError('undefined is not a function'))).toBe(false);
    expect(isTransientDbError(null)).toBe(false);
  });
});
