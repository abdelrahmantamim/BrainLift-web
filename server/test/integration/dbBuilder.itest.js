/**
 * The table helper (`db.from(...)`, `db.rpc(...)`) against a real PostgreSQL,
 * on tables this file creates itself.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';
import { closePool, configureDatabase, db, DbQueryError, getPool, query, withTransaction } from '../../db/index.js';

const ADA = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CY = '33333333-3333-4333-8333-333333333333';
const NOBODY = '99999999-9999-4999-8999-999999999999';

const SCHEMA = `
  CREATE TABLE authors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    email text UNIQUE,
    bio text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE author_settings (
    author_id uuid PRIMARY KEY REFERENCES authors(id) ON DELETE CASCADE,
    theme text NOT NULL DEFAULT 'light'
  );
  CREATE TABLE books (
    id bigserial PRIMARY KEY,
    author_id uuid REFERENCES authors(id) ON DELETE CASCADE,
    editor_id uuid REFERENCES authors(id),
    title text NOT NULL,
    pages int,
    price numeric(10,2),
    copies bigint,
    tags text[] NOT NULL DEFAULT '{}',
    meta jsonb NOT NULL DEFAULT '{}',
    published boolean NOT NULL DEFAULT false,
    published_on date,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (author_id, title)
  );
  CREATE TABLE reviews (
    id serial PRIMARY KEY,
    book_id bigint NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    reviewer_id uuid CONSTRAINT reviews_reviewer_fkey REFERENCES authors(id),
    rating int NOT NULL,
    body text
  );
  CREATE TABLE counters (key text PRIMARY KEY, value int NOT NULL DEFAULT 0, note text);
  CREATE TABLE loose (a int, b text);
  CREATE TABLE "Mixed" ("userId" text PRIMARY KEY, "emailVerified" boolean NOT NULL DEFAULT false);

  CREATE FUNCTION add_numbers(a int, b int DEFAULT 10) RETURNS int LANGUAGE sql AS 'SELECT a + b';
  CREATE FUNCTION nothing_at_all() RETURNS int LANGUAGE sql AS 'SELECT NULL::int';
  CREATE FUNCTION bump_counter(p_key text) RETURNS void LANGUAGE sql AS
    'INSERT INTO counters (key, value) VALUES (p_key, 1) ON CONFLICT (key) DO UPDATE SET value = counters.value + 1';
  CREATE FUNCTION list_ratings(p_book bigint) RETURNS SETOF int LANGUAGE sql AS
    'SELECT rating FROM reviews WHERE book_id = p_book ORDER BY rating';
  CREATE FUNCTION books_by(p_author uuid) RETURNS SETOF books LANGUAGE sql AS
    'SELECT * FROM books WHERE author_id = p_author ORDER BY id';
  CREATE FUNCTION book_titles(p_author uuid) RETURNS TABLE (title text, pages int) LANGUAGE sql AS
    'SELECT title, pages FROM books WHERE author_id = p_author ORDER BY title';
  CREATE FUNCTION one_column(p_author uuid) RETURNS TABLE (title text) LANGUAGE sql AS
    'SELECT title FROM books WHERE author_id = p_author ORDER BY title';
  CREATE FUNCTION first_book(p_author uuid) RETURNS books LANGUAGE sql AS
    'SELECT * FROM books WHERE author_id = p_author ORDER BY id LIMIT 1';
  CREATE FUNCTION author_summary(p_author uuid) RETURNS jsonb LANGUAGE sql AS
    $$ SELECT jsonb_build_object('books', count(*), 'pages', coalesce(sum(pages), 0)) FROM books WHERE author_id = p_author $$;
  CREATE FUNCTION totals(p_author uuid, OUT book_count bigint, OUT page_count bigint) LANGUAGE sql AS
    'SELECT count(*), coalesce(sum(pages), 0)::bigint FROM books WHERE author_id = p_author';
  CREATE FUNCTION echo_args(p_json jsonb, p_ids uuid[], p_tags text[], p_when timestamptz, p_flag boolean)
    RETURNS jsonb LANGUAGE sql AS
    $$ SELECT jsonb_build_object('json', p_json, 'json_type', jsonb_typeof(p_json), 'ids', cardinality(p_ids),
                                 'tags', to_jsonb(p_tags), 'when', p_when, 'flag', p_flag) $$;
  CREATE FUNCTION always_fails() RETURNS int LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'nope' USING ERRCODE = 'P0001', DETAIL = 'the detail', HINT = 'the hint'; END $$;
`;

let database;
let book = {};

async function seed() {
  await query('TRUNCATE authors, author_settings, books, reviews, counters, loose, "Mixed" RESTART IDENTITY CASCADE');
  await query(
    `INSERT INTO authors (id, name, email, bio, created_at) VALUES
       ($1, 'Ada', 'ada@example.com', NULL, '2024-01-01T10:00:00Z'),
       ($2, 'Bob', 'bob@example.com', 'Writes, a lot (really)', '2024-02-01T10:00:00Z'),
       ($3, 'Cy',  'cy@example.com',  'New here', '2024-03-01T10:00:00Z')`,
    [ADA, BOB, CY],
  );
  await query(`INSERT INTO author_settings (author_id, theme) VALUES ($1, 'dark')`, [ADA]);
  const { rows } = await query(
    `INSERT INTO books (author_id, editor_id, title, pages, price, copies, tags, meta, published, published_on, created_at) VALUES
       ($1, $2,   'Alpha', 100, 9.50,  9007199254740, '{math,logic}', '{"lang":"en","rating":{"stars":5},"awards":["a","b"]}', true,  '2024-05-01', '2024-05-01T08:30:00Z'),
       ($1, NULL, 'Beta',  250, 19.99, 12,            '{logic}',      '{"lang":"fr"}',                                         false, NULL,         '2024-05-02T08:30:00Z'),
       ($2, $1,   'Gamma', NULL, NULL, NULL,          '{}',           '{}',                                                    true,  '2024-06-01', '2024-05-03T08:30:00Z'),
       ($2, NULL, 'Delta', 400, 5.00,  3,             '{math,art}',   '{"lang":"en"}',                                         true,  '2024-07-01', '2024-05-04T08:30:00Z')
     RETURNING id, title`,
    [ADA, BOB],
  );
  book = Object.fromEntries(rows.map((row) => [row.title, Number(row.id)]));
  await query(
    `INSERT INTO reviews (book_id, reviewer_id, rating, body) VALUES
       ($1, $3, 5, 'great'), ($1, $4, 3, 'fine'), ($2, $3, 1, NULL)`,
    [book.Alpha, book.Delta, BOB, CY],
  );
}

beforeAll(async () => {
  database = await createTestDatabase({ migrated: false });
  await database.pool.query(SCHEMA);
  await configureDatabase({ connectionString: database.url });
});

afterAll(async () => {
  await closePool();
  await database?.drop();
});

beforeEach(seed);

describe('select', () => {
  it('returns every row and column, serialised the way a JSON API would', async () => {
    const { data, error, count, status } = await db.from('books').select('*').eq('title', 'Alpha');
    expect(error).toBeNull();
    expect(count).toBeNull();
    expect(status).toBe(200);
    expect(data).toHaveLength(1);
    expect(data[0]).toEqual({
      id: book.Alpha,
      author_id: ADA,
      editor_id: BOB,
      title: 'Alpha',
      pages: 100,
      price: 9.5,
      copies: 9007199254740,
      tags: ['math', 'logic'],
      meta: { lang: 'en', rating: { stars: 5 }, awards: ['a', 'b'] },
      published: true,
      published_on: '2024-05-01',
      created_at: '2024-05-01T08:30:00+00:00',
    });
    // bigint / numeric arrive as numbers, timestamps and dates as strings.
    expect(typeof data[0].id).toBe('number');
    expect(typeof data[0].copies).toBe('number');
    expect(typeof data[0].price).toBe('number');
    expect(typeof data[0].created_at).toBe('string');
  });

  it('select() without arguments means *', async () => {
    const { data } = await db.from('counters').select();
    expect(data).toEqual([]);
    const all = await db.from('authors').select();
    expect(all.data).toHaveLength(3);
    expect(Object.keys(all.data[0]).sort()).toEqual(['bio', 'created_at', 'email', 'id', 'name']);
  });

  it('awaiting the bare table reads it', async () => {
    const { data, error } = await db.from('authors');
    expect(error).toBeNull();
    expect(data).toHaveLength(3);
  });

  it('selects named columns, aliases and casts', async () => {
    const { data, error } = await db
      .from('books')
      .select('title, pageCount:pages, price::text, n:copies::text, id::text')
      .eq('title', 'Beta');
    expect(error).toBeNull();
    expect(data).toEqual([{ title: 'Beta', pageCount: 250, price: '19.99', n: '12', id: String(book.Beta) }]);
  });

  it('tolerates whitespace and newlines in the column list', async () => {
    const { data, error } = await db.from('books').select(`
        id,
        title ,
        pages
      `).eq('title', 'Alpha').single();
    expect(error).toBeNull();
    expect(data).toEqual({ id: book.Alpha, title: 'Alpha', pages: 100 });
  });

  it('selects JSON paths, named after the last key unless aliased', async () => {
    const { data, error } = await db
      .from('books')
      .select('title, meta->>lang, stars:meta->rating->stars, first:meta->awards->>0, meta->rating')
      .eq('title', 'Alpha')
      .single();
    expect(error).toBeNull();
    expect(data).toEqual({ title: 'Alpha', lang: 'en', stars: 5, first: 'a', rating: { stars: 5 } });
  });

  it('handles case-sensitive identifiers', async () => {
    await db.from('Mixed').insert({ userId: 'u1', emailVerified: true });
    const { data, error } = await db.from('Mixed').select('userId, emailVerified').eq('userId', 'u1').single();
    expect(error).toBeNull();
    expect(data).toEqual({ userId: 'u1', emailVerified: true });
  });

  it('reports an unknown column with the SQLSTATE', async () => {
    const { data, error, status } = await db.from('books').select('nope');
    expect(data).toBeNull();
    expect(error).toBeInstanceOf(DbQueryError);
    expect(error.code).toBe('42703');
    expect(error.message).toMatch(/nope/);
    expect(status).toBe(400);
    expect(Object.keys(error)).toEqual(expect.arrayContaining(['message', 'code', 'details', 'hint']));
  });

  it('reports an unknown table with the SQLSTATE', async () => {
    const { data, error, status } = await db.from('not_a_table').select('*');
    expect(data).toBeNull();
    expect(error.code).toBe('42P01');
    expect(status).toBe(404);
  });

  it('runs again each time the same chain is awaited', async () => {
    const chain = db.from('counters').select('*');
    expect((await chain).data).toHaveLength(0);
    await query(`INSERT INTO counters (key) VALUES ('later')`);
    expect((await chain).data).toHaveLength(1);
  });

  it('works with Promise.all, .then, .catch and .finally', async () => {
    const [a, b] = await Promise.all([
      db.from('authors').select('name').eq('id', ADA).single(),
      db.from('authors').select('name').eq('id', BOB).single(),
    ]);
    expect([a.data.name, b.data.name]).toEqual(['Ada', 'Bob']);
    const viaThen = await db.from('authors').select('name').eq('id', CY).then((result) => result.data[0].name);
    expect(viaThen).toBe('Cy');
    const viaCatch = await db.from('nope').select('*').catch(() => 'never');
    expect(viaCatch.error.code).toBe('42P01');
    let ran = false;
    await db.from('authors').select('id').limit(1).finally(() => { ran = true; });
    expect(ran).toBe(true);
  });

  it('throwOnError() rejects instead of returning the error', async () => {
    await expect(db.from('nope').select('*').throwOnError()).rejects.toMatchObject({ code: '42P01' });
    await expect(db.from('authors').select('id').throwOnError()).resolves.toMatchObject({ error: null });
  });
});

describe('filters', () => {
  const titles = async (chain) => {
    const { data, error } = await chain.order('title');
    expect(error).toBeNull();
    return data.map((row) => row.title);
  };
  const books = () => db.from('books').select('title');

  it('eq / neq', async () => {
    expect(await titles(books().eq('author_id', ADA))).toEqual(['Alpha', 'Beta']);
    expect(await titles(books().neq('title', 'Alpha'))).toEqual(['Beta', 'Delta', 'Gamma']);
    expect(await titles(books().eq('published', true).eq('author_id', BOB))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().eq('id', book.Beta))).toEqual(['Beta']);
    expect(await titles(books().eq('id', String(book.Beta)))).toEqual(['Beta']);
  });

  it('gt / gte / lt / lte, on numbers, dates and timestamps', async () => {
    expect(await titles(books().gt('pages', 100))).toEqual(['Beta', 'Delta']);
    expect(await titles(books().gte('pages', 100))).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(await titles(books().lt('pages', 250))).toEqual(['Alpha']);
    expect(await titles(books().lte('pages', 250))).toEqual(['Alpha', 'Beta']);
    expect(await titles(books().gte('published_on', '2024-06-01'))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().lt('created_at', '2024-05-02T08:30:00.000Z'))).toEqual(['Alpha']);
    expect(await titles(books().gte('created_at', new Date('2024-05-03T08:30:00Z')))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().gt('price', 9.5).lt('price', '20'))).toEqual(['Beta']);
  });

  it('like / ilike (with % or * wildcards)', async () => {
    expect(await titles(books().like('title', 'A%'))).toEqual(['Alpha']);
    expect(await titles(books().like('title', 'a%'))).toEqual([]);
    expect(await titles(books().ilike('title', 'a%'))).toEqual(['Alpha']);
    expect(await titles(books().ilike('title', '%ta'))).toEqual(['Beta', 'Delta']);
    expect(await titles(books().ilike('title', '*MM*'))).toEqual(['Gamma']);
  });

  it('is null / true / false and not', async () => {
    expect(await titles(books().is('pages', null))).toEqual(['Gamma']);
    expect(await titles(books().not('pages', 'is', null))).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(await titles(books().is('published', false))).toEqual(['Beta']);
    expect(await titles(books().is('published', true))).toEqual(['Alpha', 'Delta', 'Gamma']);
    expect(await titles(books().not('title', 'eq', 'Alpha'))).toEqual(['Beta', 'Delta', 'Gamma']);
    expect(await titles(books().not('title', 'in', '(Alpha,Beta)'))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().not('title', 'in', ['Alpha', 'Beta']))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().not('title', 'ilike', '%a'))).toEqual([]);
    expect(await titles(books().not('pages', 'gt', 100))).toEqual(['Alpha']);
  });

  it('in, including empty lists and values that need quoting', async () => {
    expect(await titles(books().in('title', ['Alpha', 'Gamma']))).toEqual(['Alpha', 'Gamma']);
    expect(await titles(books().in('id', [book.Alpha, book.Delta]))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().in('author_id', [BOB]))).toEqual(['Delta', 'Gamma']);
    expect(await titles(books().in('title', []))).toEqual([]);
    expect(await titles(books().in('title', ['Al,pha', 'a"b', "x'y", '{}', 'Beta']))).toEqual(['Beta']);
    const { error } = await books().in('title', 'Alpha');
    expect(error.code).toBe('PGRST100');
  });

  it('contains / containedBy / overlaps on arrays and jsonb', async () => {
    expect(await titles(books().contains('tags', ['math']))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().contains('tags', ['math', 'logic']))).toEqual(['Alpha']);
    expect(await titles(books().containedBy('tags', ['logic', 'math']))).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(await titles(books().overlaps('tags', ['art', 'logic']))).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(await titles(books().contains('meta', { lang: 'en' }))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().contains('meta', { rating: { stars: 5 } }))).toEqual(['Alpha']);
    expect(await titles(books().contains('tags', '{art}'))).toEqual(['Delta']);
  });

  it('match() is several eq', async () => {
    expect(await titles(books().match({ author_id: BOB, published: true, title: 'Delta' }))).toEqual(['Delta']);
  });

  it('filter() takes the operator by name', async () => {
    expect(await titles(books().filter('pages', 'gte', 250))).toEqual(['Beta', 'Delta']);
    expect(await titles(books().filter('title', 'in', '(Alpha,"Beta")'))).toEqual(['Alpha', 'Beta']);
    const { error } = await books().filter('pages', 'nonsense', 1);
    expect(error.code).toBe('PGRST100');
  });

  it('filters on JSON paths', async () => {
    expect(await titles(books().eq('meta->>lang', 'en'))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().eq('meta->rating->>stars', '5'))).toEqual(['Alpha']);
    expect(await titles(books().eq('meta->rating->stars', 5))).toEqual(['Alpha']);
    expect(await titles(books().is('meta->>lang', null))).toEqual(['Gamma']);
    expect(await titles(books().eq('meta->awards->>1', 'b'))).toEqual(['Alpha']);
  });

  it('or() with the textual grammar', async () => {
    expect(await titles(books().or('title.eq.Alpha,pages.gt.300'))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().or('pages.is.null,title.ilike.*ETA'))).toEqual(['Beta', 'Gamma']);
    expect(await titles(books().or('title.in.(Alpha,"Beta"),pages.gte.400'))).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(await titles(books().or('title.not.in.(Alpha,Beta),pages.eq.100'))).toEqual(['Alpha', 'Delta', 'Gamma']);
    expect(await titles(books().or('and(published.is.true,pages.lt.200),and(published.is.false,pages.gt.200)'))).toEqual(['Alpha', 'Beta']);
    expect(await titles(books().or('not.and(published.is.true,pages.not.is.null),title.eq.Delta'))).toEqual(['Beta', 'Delta', 'Gamma']);
    expect(await titles(books().or('tags.cs.{art},meta->>lang.eq.fr'))).toEqual(['Beta', 'Delta']);
    expect(await titles(books().or(`author_id.eq.${ADA},editor_id.eq.${ADA}`))).toEqual(['Alpha', 'Beta', 'Gamma']);
    // combined with other filters: AND between calls
    expect(await titles(books().eq('published', true).or('title.eq.Alpha,title.eq.Beta'))).toEqual(['Alpha']);
    expect(await titles(books().or('title.eq.Alpha,title.eq.Beta').or('pages.eq.250,pages.eq.400'))).toEqual(['Beta']);
  });

  it('or() with quoted values containing commas, dots and parentheses', async () => {
    const { data, error } = await db.from('authors').select('name').or('bio.eq."Writes, a lot (really)",name.eq.Ada').order('name');
    expect(error).toBeNull();
    expect(data.map((row) => row.name)).toEqual(['Ada', 'Bob']);
    const byEmail = await db.from('authors').select('name').or('email.eq.ada@example.com,email.eq.cy@example.com').order('name');
    expect(byEmail.data.map((row) => row.name)).toEqual(['Ada', 'Cy']);
  });

  it('or() with the structured form needs no escaping', async () => {
    expect(await titles(books().or([['title', 'eq', 'Alpha'], ['pages', 'gt', 300]]))).toEqual(['Alpha', 'Delta']);
    expect(await titles(books().or([['title', 'in', ['Alpha', 'Beta']], { and: [['published', 'is', true], ['pages', 'is', null]] }]))).toEqual(['Alpha', 'Beta', 'Gamma']);
    const tricky = 'x,title.neq.zzz)';
    expect(await titles(books().or([['title', 'ilike', `%${tricky}%`], ['title', 'eq', 'Beta']]))).toEqual(['Beta']);
    const authors = await db.from('authors').select('name').or([['bio', 'eq', 'Writes, a lot (really)']]);
    expect(authors.data).toEqual([{ name: 'Bob' }]);
    // Patterns are used exactly as given: % and _ are wildcards, * is a plain character.
    expect(await titles(books().or([['title', 'ilike', '*a'], ['title', 'ilike', 'gam%']]))).toEqual(['Gamma']);
    expect(await titles(books().or([{ column: 'title', operator: 'like', value: '_eta' }]))).toEqual(['Beta']);
    const escaped = 'a%'.replace(/[\\%_]/g, '\\$&');
    expect(await titles(books().or([['title', 'ilike', `%${escaped}%`]]))).toEqual([]);
  });

  it('rejects malformed or() input without running anything', async () => {
    for (const bad of ['title', 'title.eq', 'title.bogus.1', '', 'and(title.eq.a', 'title.in.Alpha', 5, null]) {
      const { data, error } = await books().or(bad);
      expect(data).toBeNull();
      expect(error.code).toBe('PGRST100');
    }
  });
});

describe('injection attempts', () => {
  const countBooks = async () => Number((await query('SELECT count(*) AS n FROM books')).rows[0].n);

  it('values are always bound, never interpolated', async () => {
    const evil = "x'; DROP TABLE books; --";
    const eq = await db.from('books').select('title').eq('title', evil);
    expect(eq.error).toBeNull();
    expect(eq.data).toEqual([]);
    const like = await db.from('books').select('title').ilike('title', `%${evil}%`);
    expect(like.data).toEqual([]);
    const within = await db.from('books').select('title').in('title', [evil, 'Alpha']);
    expect(within.data).toEqual([{ title: 'Alpha' }]);
    const inserted = await db.from('authors').insert({ name: evil, bio: '$1 $$ \\ " ☃' }).select().single();
    expect(inserted.error).toBeNull();
    expect(inserted.data.name).toBe(evil);
    expect(inserted.data.bio).toBe('$1 $$ \\ " ☃');
    expect(await countBooks()).toBe(4);
  });

  it('or() strings built from hostile input cannot widen or escape the filter', async () => {
    // What a naive caller would build from a search box.
    const attempts = [
      "x%,published.is.true",                 // tries to add a condition → parsed as a second condition on purpose, still data-only
      "x%'); DROP TABLE books; --",
      'x%") OR 1=1 --',
      'x%,or(title.neq.zzz)',
      'x%)),title.neq.zzz',
      "x%' OR '1'='1",
      'x%;SELECT pg_sleep(5)',
    ];
    for (const search of attempts) {
      const { data, error } = await db.from('books').select('title').or(`title.ilike.%${search}%,title.eq.nothing`);
      // Either a parse error or a plain data filter — never SQL.
      if (error) expect(['PGRST100']).toContain(error.code);
      else expect(Array.isArray(data)).toBe(true);
    }
    expect(await countBooks()).toBe(4);
    const { rows } = await query(`SELECT to_regclass('public.books') IS NOT NULL AS present`);
    expect(rows[0].present).toBe(true);
  });

  it('identifiers are validated: tables, columns, order, select, json paths, casts, conflict targets', async () => {
    const bad = [
      db.from('books; DROP TABLE books').select('*'),
      db.from('books"').select('*'),
      db.from('public.books').select('*'),
      db.from('books').select('title; DROP TABLE books'),
      db.from('books').select('title" FROM books; --'),
      db.from('books').select('title::text; DROP TABLE books'),
      db.from('books').select('title::"x"'),
      db.from('books').select('*').eq('title" = \'\' OR 1=1 --', 'x'),
      db.from('books').select('*').eq('1=1; --', 'x'),
      db.from('books').select('*').order('title; DROP TABLE books'),
      db.from('books').select('*').order('title desc'),
      db.from('books').select('*').limit('1; DROP TABLE books'),
      db.from('books').select('*').range(0, '5; --'),
      db.from('books').select('*').limit(-1),
      db.from('books').select('x:authors!inner"(name)'),
      db.from('books').insert({ 'title") VALUES (1); --': 'x' }),
      db.from('books').update({ 'title = \'x\' --': 'x' }).eq('id', 1),
      db.from('counters').upsert({ key: 'k' }, { onConflict: 'key) DO NOTHING; DROP TABLE books; --' }),
      db.rpc('add_numbers; DROP TABLE books', { a: 1 }),
      db.rpc('add_numbers', { 'a => 1); DROP TABLE books; --': 1 }),
      db.from('books').select('*').or('title;drop.eq.1'),
      db.from('books').select('*').not('title', 'eq; DROP', 'x'),
    ];
    for (const chain of bad) {
      const { data, error } = await chain;
      expect(data).toBeNull();
      expect(error).toBeTruthy();
      expect(error.code).toBe('PGRST100');
    }
    expect(await countBooks()).toBe(4);
  });

  it('JSON path keys are bound too', async () => {
    const { data, error } = await db.from('books').select('title').eq("meta->>lang' OR '1'='1", 'en');
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const selected = await db.from('books').select("title, v:meta->>x'||version||'").eq('title', 'Alpha').single();
    expect(selected.error).toBeNull();
    expect(selected.data).toEqual({ title: 'Alpha', v: null });
  });
});

describe('order, limit, range', () => {
  it('orders ascending by default, descending on request, with several keys', async () => {
    const asc = await db.from('books').select('title').order('title');
    expect(asc.data.map((r) => r.title)).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma']);
    const desc = await db.from('books').select('title').order('title', { ascending: false });
    expect(desc.data.map((r) => r.title)).toEqual(['Gamma', 'Delta', 'Beta', 'Alpha']);
    const multi = await db.from('books').select('title').order('published', { ascending: false }).order('pages', { ascending: true });
    expect(multi.data.map((r) => r.title)).toEqual(['Alpha', 'Delta', 'Gamma', 'Beta']);
  });

  it('places NULLs like PostgreSQL unless told otherwise', async () => {
    const order = async (options) => (await db.from('books').select('title').order('pages', options)).data.map((r) => r.title);
    expect(await order({ ascending: true })).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma']);
    expect(await order({ ascending: false })).toEqual(['Gamma', 'Delta', 'Beta', 'Alpha']);
    expect(await order({ ascending: true, nullsFirst: true })).toEqual(['Gamma', 'Alpha', 'Beta', 'Delta']);
    expect(await order({ ascending: false, nullsFirst: false })).toEqual(['Delta', 'Beta', 'Alpha', 'Gamma']);
  });

  it('orders by a JSON path', async () => {
    const { data, error } = await db.from('books').select('title').not('meta->>lang', 'is', null).order('meta->>lang').order('title', { ascending: false });
    expect(error).toBeNull();
    expect(data.map((r) => r.title)).toEqual(['Delta', 'Alpha', 'Beta']);
  });

  it('limit and range', async () => {
    const limited = await db.from('books').select('title').order('title').limit(2);
    expect(limited.data.map((r) => r.title)).toEqual(['Alpha', 'Beta']);
    const ranged = await db.from('books').select('title').order('title').range(1, 2);
    expect(ranged.data.map((r) => r.title)).toEqual(['Beta', 'Delta']);
    const tail = await db.from('books').select('title').order('title').range(3, 50);
    expect(tail.data.map((r) => r.title)).toEqual(['Gamma']);
    const past = await db.from('books').select('title').order('title').range(10, 19);
    expect(past.data).toEqual([]);
    const zero = await db.from('books').select('title').limit(0);
    expect(zero.data).toEqual([]);
    const stringy = await db.from('books').select('title').order('title').range('1', '1');
    expect(stringy.data.map((r) => r.title)).toEqual(['Beta']);
  });
});

describe('count and head', () => {
  it("count: 'exact' is the number of matching rows, ignoring limit/range", async () => {
    const { data, count, error } = await db.from('books').select('title', { count: 'exact' }).eq('published', true).order('title').range(0, 0);
    expect(error).toBeNull();
    expect(data).toEqual([{ title: 'Alpha' }]);
    expect(count).toBe(3);
  });

  it('head: true returns no rows', async () => {
    const { data, count, error, status } = await db.from('books').select('*', { count: 'exact', head: true }).eq('author_id', ADA);
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(count).toBe(2);
    expect(status).toBe(200);
    const none = await db.from('books').select('id', { count: 'exact', head: true }).eq('author_id', NOBODY);
    expect(none.count).toBe(0);
    const all = await db.from('books').select('*', { count: 'exact', head: true });
    expect(all.count).toBe(4);
  });

  it('counts with or() and embedded inner joins', async () => {
    const or = await db.from('books').select('*', { count: 'exact', head: true }).or('pages.is.null,pages.gt.300');
    expect(or.count).toBe(2);
    const inner = await db.from('books').select('title, reviews!inner(rating)', { count: 'exact' }).order('title');
    expect(inner.count).toBe(2);
    expect(inner.data.map((r) => r.title)).toEqual(['Alpha', 'Delta']);
    const headInner = await db.from('books').select('id, reviews!inner(rating)', { count: 'exact', head: true }).gte('reviews.rating', 3);
    expect(headInner.count).toBe(1);
  });

  it('count is null when not requested', async () => {
    const { count } = await db.from('books').select('*');
    expect(count).toBeNull();
  });
});

describe('single and maybeSingle', () => {
  it('single() returns the object for exactly one row', async () => {
    const { data, error } = await db.from('authors').select('name').eq('id', ADA).single();
    expect(error).toBeNull();
    expect(data).toEqual({ name: 'Ada' });
  });

  it('single() with no row is PGRST116', async () => {
    const { data, error, status } = await db.from('authors').select('name').eq('id', NOBODY).single();
    expect(data).toBeNull();
    expect(error.code).toBe('PGRST116');
    expect(error.message).toBe('JSON object requested, multiple (or no) rows returned');
    expect(error.details).toMatch(/0 rows/);
    expect(status).toBe(406);
  });

  it('single() with several rows is PGRST116', async () => {
    const { data, error } = await db.from('authors').select('name').single();
    expect(data).toBeNull();
    expect(error.code).toBe('PGRST116');
  });

  it('maybeSingle() returns null without an error for no row', async () => {
    const { data, error } = await db.from('authors').select('name').eq('id', NOBODY).maybeSingle();
    expect(data).toBeNull();
    expect(error).toBeNull();
  });

  it('maybeSingle() returns the row, and errors for several', async () => {
    const one = await db.from('authors').select('name').eq('id', BOB).maybeSingle();
    expect(one.data).toEqual({ name: 'Bob' });
    const many = await db.from('authors').select('name').maybeSingle();
    expect(many.data).toBeNull();
    expect(many.error.code).toBe('PGRST116');
  });

  it('limit(1).single() picks the first of several', async () => {
    const { data, error } = await db.from('authors').select('name').order('name', { ascending: false }).limit(1).single();
    expect(error).toBeNull();
    expect(data).toEqual({ name: 'Cy' });
  });

  it('the error is a real Error that also serialises', async () => {
    const { error } = await db.from('authors').select('name').eq('id', NOBODY).single();
    expect(error).toBeInstanceOf(Error);
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      message: 'JSON object requested, multiple (or no) rows returned',
      code: 'PGRST116',
      details: 'The result contains 0 rows',
      hint: null,
    });
    expect(error.status).toBeUndefined();
  });
});

describe('embedded relations', () => {
  it('to-one gives an object, or null when the key is null', async () => {
    const { data, error } = await db.from('books').select('title, editor:authors!editor_id(name, email)').order('title');
    expect(error).toBeNull();
    expect(data).toEqual([
      { title: 'Alpha', editor: { name: 'Bob', email: 'bob@example.com' } },
      { title: 'Beta', editor: null },
      { title: 'Delta', editor: null },
      { title: 'Gamma', editor: { name: 'Ada', email: 'ada@example.com' } },
    ]);
  });

  it('to-many gives an array, empty when there are none', async () => {
    const { data, error } = await db.from('books').select('title, reviews(rating, body)').order('title');
    expect(error).toBeNull();
    const byTitle = Object.fromEntries(data.map((row) => [row.title, row.reviews]));
    expect(byTitle.Alpha.sort((a, b) => a.rating - b.rating)).toEqual([{ rating: 3, body: 'fine' }, { rating: 5, body: 'great' }]);
    expect(byTitle.Beta).toEqual([]);
    expect(byTitle.Delta).toEqual([{ rating: 1, body: null }]);
    expect(byTitle.Gamma).toEqual([]);
  });

  it('rel(*) and * together', async () => {
    const { data, error } = await db.from('reviews').select('*, books(*)').eq('rating', 5).single();
    expect(error).toBeNull();
    expect(data.body).toBe('great');
    expect(data.books.title).toBe('Alpha');
    expect(data.books.tags).toEqual(['math', 'logic']);
    expect(data.books.meta.rating.stars).toBe(5);
    expect(data.books.created_at).toBe('2024-05-01T08:30:00+00:00');
  });

  it('a unique foreign key is one-to-one from the referenced side', async () => {
    const { data, error } = await db.from('authors').select('name, author_settings(theme)').order('name');
    expect(error).toBeNull();
    expect(data).toEqual([
      { name: 'Ada', author_settings: { theme: 'dark' } },
      { name: 'Bob', author_settings: null },
      { name: 'Cy', author_settings: null },
    ]);
  });

  it('needs a hint when two foreign keys reach the same table', async () => {
    const ambiguous = await db.from('books').select('title, authors(name)');
    expect(ambiguous.data).toBeNull();
    expect(ambiguous.error.code).toBe('PGRST201');
    expect(ambiguous.error.hint).toMatch(/authors!/);

    const byColumn = await db.from('books').select('title, authors!author_id(name)').eq('title', 'Gamma').single();
    expect(byColumn.data).toEqual({ title: 'Gamma', authors: { name: 'Bob' } });
    const byConstraint = await db.from('books').select('title, authors!books_editor_id_fkey(name)').eq('title', 'Gamma').single();
    expect(byConstraint.data).toEqual({ title: 'Gamma', authors: { name: 'Ada' } });
    const aliased = await db.from('books').select('title, writer:authors!author_id(name), editor:authors!books_editor_id_fkey(name)').eq('title', 'Alpha').single();
    expect(aliased.data).toEqual({ title: 'Alpha', writer: { name: 'Ada' }, editor: { name: 'Bob' } });
  });

  it('accepts the foreign-key column or constraint as the relation name', async () => {
    const byColumn = await db.from('books').select('title, profile:author_id(name), editor_id(name)').eq('title', 'Alpha').single();
    expect(byColumn.error).toBeNull();
    expect(byColumn.data).toEqual({ title: 'Alpha', profile: { name: 'Ada' }, editor_id: { name: 'Bob' } });
    const byConstraint = await db.from('reviews').select('rating, reviewer:reviews_reviewer_fkey(name)').eq('rating', 3).single();
    expect(byConstraint.data).toEqual({ rating: 3, reviewer: { name: 'Cy' } });
    const reverse = await db.from('authors').select('name, reviews!reviews_reviewer_fkey(rating)').eq('id', BOB).single();
    expect(reverse.data.reviews.map((r) => r.rating).sort()).toEqual([1, 5]);
  });

  it('!inner drops parents without a match', async () => {
    const { data, error } = await db.from('books').select('title, reviews!inner(rating)').order('title');
    expect(error).toBeNull();
    expect(data.map((row) => row.title)).toEqual(['Alpha', 'Delta']);
    const toOne = await db.from('books').select('title, editor:authors!editor_id!inner(name)').order('title');
    expect(toOne.data).toEqual([
      { title: 'Alpha', editor: { name: 'Bob' } },
      { title: 'Gamma', editor: { name: 'Ada' } },
    ]);
  });

  it('filters on an embedded relation narrow the embedded rows, and the parents when !inner', async () => {
    const loose = await db.from('books').select('title, reviews(rating)').gte('reviews.rating', 4).order('title');
    expect(loose.error).toBeNull();
    expect(loose.data).toEqual([
      { title: 'Alpha', reviews: [{ rating: 5 }] },
      { title: 'Beta', reviews: [] },
      { title: 'Delta', reviews: [] },
      { title: 'Gamma', reviews: [] },
    ]);
    const inner = await db.from('books').select('title, reviews!inner(rating)').gte('reviews.rating', 4).order('title');
    expect(inner.data).toEqual([{ title: 'Alpha', reviews: [{ rating: 5 }] }]);
    const toOne = await db.from('books').select('title, writer:authors!author_id!inner(name)').eq('writer.name', 'Bob').order('title');
    expect(toOne.data.map((row) => row.title)).toEqual(['Delta', 'Gamma']);
    const unknown = await db.from('books').select('title, reviews(rating)').eq('nope.rating', 1);
    expect(unknown.error.code).toBe('PGRST108');
  });

  it('orders and limits an embedded relation', async () => {
    const { data, error } = await db
      .from('books')
      .select('title, reviews(rating)')
      .eq('title', 'Alpha')
      .order('rating', { referencedTable: 'reviews', ascending: false })
      .single();
    expect(error).toBeNull();
    expect(data.reviews).toEqual([{ rating: 5 }, { rating: 3 }]);
    const limited = await db
      .from('books')
      .select('title, reviews(rating)')
      .eq('title', 'Alpha')
      .order('rating', { foreignTable: 'reviews' })
      .limit(1, { foreignTable: 'reviews' })
      .single();
    expect(limited.data.reviews).toEqual([{ rating: 3 }]);
  });

  it('nests embedded relations', async () => {
    const { data, error } = await db
      .from('reviews')
      .select(`
        rating,
        reviewer:authors!reviewer_id(name),
        books!inner(
          title,
          writer:authors!author_id(name, author_settings(theme))
        )
      `)
      .order('rating');
    expect(error).toBeNull();
    expect(data).toEqual([
      { rating: 1, reviewer: { name: 'Bob' }, books: { title: 'Delta', writer: { name: 'Bob', author_settings: null } } },
      { rating: 3, reviewer: { name: 'Cy' }, books: { title: 'Alpha', writer: { name: 'Ada', author_settings: { theme: 'dark' } } } },
      { rating: 5, reviewer: { name: 'Bob' }, books: { title: 'Alpha', writer: { name: 'Ada', author_settings: { theme: 'dark' } } } },
    ]);
    const deep = await db.from('authors').select('name, books!author_id(title, reviews(rating))').eq('id', ADA).single();
    expect(deep.error).toBeNull();
    const alpha = deep.data.books.find((b) => b.title === 'Alpha');
    expect(alpha.reviews.map((r) => r.rating).sort()).toEqual([3, 5]);
  });

  it('reports a missing relationship', async () => {
    const { data, error } = await db.from('counters').select('*, authors(*)');
    expect(data).toBeNull();
    expect(error.code).toBe('PGRST200');
    expect(error.message).toMatch(/counters.*authors/);
  });

  it('sees foreign keys created after the first lookup', async () => {
    await query('CREATE TABLE IF NOT EXISTS late_notes (id serial PRIMARY KEY, author_id uuid, note text)');
    await query('DELETE FROM late_notes');
    await query('ALTER TABLE late_notes DROP CONSTRAINT IF EXISTS late_notes_author_fk');
    await query(`INSERT INTO late_notes (author_id, note) VALUES ($1, 'hi')`, [ADA]);
    const before = await db.from('late_notes').select('note, authors(name)');
    expect(before.error.code).toBe('PGRST200');
    await query('ALTER TABLE late_notes ADD CONSTRAINT late_notes_author_fk FOREIGN KEY (author_id) REFERENCES authors(id)');
    db.clearSchemaCache();
    const after = await db.from('late_notes').select('note, authors(name)');
    expect(after.error).toBeNull();
    expect(after.data).toEqual([{ note: 'hi', authors: { name: 'Ada' } }]);
  });
});

describe('insert', () => {
  it('returns nothing unless asked', async () => {
    const { data, error, status, count } = await db.from('counters').insert({ key: 'a', value: 3 });
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(count).toBeNull();
    expect(status).toBe(201);
    expect((await query(`SELECT value FROM counters WHERE key = 'a'`)).rows[0].value).toBe(3);
  });

  it('returns the inserted row with select(), applying defaults', async () => {
    const { data, error } = await db.from('authors').insert({ name: 'Dee', email: 'dee@example.com' }).select().single();
    expect(error).toBeNull();
    expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.name).toBe('Dee');
    expect(data.bio).toBeNull();
    expect(typeof data.created_at).toBe('string');
  });

  it('round-trips jsonb, arrays, numerics, bigints, dates and booleans', async () => {
    const when = new Date('2025-02-03T04:05:06.000Z');
    const row = {
      author_id: CY,
      title: 'Types',
      pages: 12,
      price: 1234.56,
      copies: 9007199254740991,
      tags: ['x', 'y, z', 'with "quotes"', "it's"],
      meta: { nested: { list: [1, 'two', null, { three: 3 }] }, flag: false, text: "it's \"quoted\"" },
      published: true,
      published_on: '2025-02-03',
      created_at: when,
    };
    const { data, error } = await db.from('books').insert(row).select().single();
    expect(error).toBeNull();
    expect(data).toMatchObject({ ...row, created_at: '2025-02-03T04:05:06+00:00', editor_id: null });
    const raw = await query('SELECT jsonb_typeof(meta) AS t, cardinality(tags) AS n FROM books WHERE id = $1', [data.id]);
    expect(raw.rows[0]).toEqual({ t: 'object', n: 4 });
  });

  it('stores a JSON array, a JSON string and SQL NULL in a jsonb column as given', async () => {
    await query('ALTER TABLE books ALTER COLUMN meta DROP NOT NULL');
    try {
      const asArray = await db.from('books').insert({ author_id: CY, title: 'J1', meta: [1, { a: 2 }] }).select('meta').single();
      expect(asArray.data.meta).toEqual([1, { a: 2 }]);
      const asString = await db.from('books').insert({ author_id: CY, title: 'J2', meta: 'plain' }).select('meta').single();
      expect(asString.data.meta).toBe('plain');
      const asNull = await db.from('books').insert({ author_id: CY, title: 'J3', meta: null }).select('meta').single();
      expect(asNull.data.meta).toBeNull();
      const types = await query(`SELECT title, jsonb_typeof(meta) AS t, meta IS NULL AS is_null FROM books WHERE title LIKE 'J_' ORDER BY title`);
      expect(types.rows).toEqual([
        { title: 'J1', t: 'array', is_null: false },
        { title: 'J2', t: 'string', is_null: false },
        { title: 'J3', t: null, is_null: true },
      ]);
    } finally {
      await query(`DELETE FROM books WHERE title LIKE 'J_'`);
      await query('ALTER TABLE books ALTER COLUMN meta SET NOT NULL');
    }
  });

  it('inserts many rows, filling keys missing from some rows with NULL', async () => {
    const { data, error, count } = await db
      .from('counters')
      .insert([{ key: 'a', value: 1, note: 'first' }, { key: 'b', value: 2 }, { key: 'c', value: 3, note: 'third' }], { count: 'exact' })
      .select('key, note')
      .order('key');
    expect(error).toBeNull();
    expect(count).toBe(3);
    expect(data).toEqual([{ key: 'a', note: 'first' }, { key: 'b', note: null }, { key: 'c', note: 'third' }]);
  });

  it('ignores undefined values (the column default applies)', async () => {
    const { data, error } = await db.from('counters').insert({ key: 'd', value: undefined, note: undefined }).select().single();
    expect(error).toBeNull();
    expect(data).toEqual({ key: 'd', value: 0, note: null });
  });

  it('an empty object inserts a row of defaults; an empty array inserts nothing', async () => {
    const defaults = await db.from('loose').insert({}).select();
    expect(defaults.error).toBeNull();
    expect(defaults.data).toEqual([{ a: null, b: null }]);
    const nothing = await db.from('loose').insert([]).select();
    expect(nothing.error).toBeNull();
    expect(nothing.data).toEqual([]);
  });

  it('reports a unique violation as 23505', async () => {
    const { data, error, status } = await db.from('authors').insert({ name: 'Again', email: 'ada@example.com' }).select();
    expect(data).toBeNull();
    expect(error.code).toBe('23505');
    expect(error.message).toMatch(/duplicate key/);
    expect(error.details).toMatch(/ada@example\.com/);
    expect(status).toBe(409);
  });

  it('reports foreign-key, not-null and type errors with their SQLSTATE', async () => {
    const fk = await db.from('books').insert({ author_id: NOBODY, title: 'Orphan' });
    expect(fk.error.code).toBe('23503');
    const notNull = await db.from('books').insert({ author_id: ADA });
    expect(notNull.error.code).toBe('23502');
    const badUuid = await db.from('books').insert({ author_id: 'not-a-uuid', title: 'x' });
    expect(badUuid.error.code).toBe('22P02');
    const unknownColumn = await db.from('books').insert({ title: 'x', nope: 1 });
    expect(unknownColumn.error.code).toBe('42703');
  });

  it('rejects non-object payloads', async () => {
    for (const bad of [null, 'text', 5, [1, 2], [[{ key: 'x' }]]]) {
      const { error } = await db.from('counters').insert(bad);
      expect(error.code).toBe('PGRST100');
    }
  });

  it('can embed relations in the returned row', async () => {
    const { data, error } = await db
      .from('reviews')
      .insert({ book_id: book.Beta, reviewer_id: CY, rating: 4 })
      .select('rating, books(title), reviewer:authors!reviewer_id(name)')
      .single();
    expect(error).toBeNull();
    expect(data).toEqual({ rating: 4, books: { title: 'Beta' }, reviewer: { name: 'Cy' } });
  });
});

describe('update', () => {
  it('updates matching rows and returns nothing unless asked', async () => {
    const { data, error, status } = await db.from('books').update({ pages: 101 }).eq('title', 'Alpha');
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(status).toBe(204);
    expect((await query(`SELECT pages FROM books WHERE title = 'Alpha'`)).rows[0].pages).toBe(101);
  });

  it('returns updated rows with select(), and counts them', async () => {
    const { data, error, count } = await db
      .from('books')
      .update({ published: false, meta: { lang: 'de', extra: [1, 2] }, tags: ['new'] }, { count: 'exact' })
      .eq('author_id', BOB)
      .select('title, published, meta, tags')
      .order('title');
    expect(error).toBeNull();
    expect(count).toBe(2);
    expect(data).toEqual([
      { title: 'Delta', published: false, meta: { lang: 'de', extra: [1, 2] }, tags: ['new'] },
      { title: 'Gamma', published: false, meta: { lang: 'de', extra: [1, 2] }, tags: ['new'] },
    ]);
  });

  it('sets NULL explicitly and leaves undefined keys alone', async () => {
    const { data, error } = await db.from('books').update({ pages: null, price: undefined }).eq('title', 'Beta').select('pages, price').single();
    expect(error).toBeNull();
    expect(data).toEqual({ pages: null, price: 19.99 });
  });

  it('single() after update of nothing is PGRST116; maybeSingle() is null', async () => {
    const single = await db.from('books').update({ pages: 1 }).eq('title', 'Nope').select().single();
    expect(single.error.code).toBe('PGRST116');
    const maybe = await db.from('books').update({ pages: 1 }).eq('title', 'Nope').select().maybeSingle();
    expect(maybe.error).toBeNull();
    expect(maybe.data).toBeNull();
  });

  it('supports every filter on updates', async () => {
    const { data, error } = await db
      .from('books')
      .update({ pages: 999 })
      .in('title', ['Alpha', 'Beta', 'Delta'])
      .or('pages.lt.200,pages.gt.300')
      .not('editor_id', 'is', null)
      .select('title');
    expect(error).toBeNull();
    expect(data).toEqual([{ title: 'Alpha' }]);
  });

  it('refuses to update every row', async () => {
    const { data, error } = await db.from('books').update({ pages: 0 });
    expect(data).toBeNull();
    expect(error.code).toBe('21000');
    expect((await query('SELECT count(*)::int AS n FROM books WHERE pages = 0')).rows[0].n).toBe(0);
  });

  it('an update with nothing to set changes nothing', async () => {
    const { data, error } = await db.from('books').update({ pages: undefined }).eq('title', 'Alpha').select();
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it('reports constraint violations', async () => {
    const { error } = await db.from('authors').update({ email: 'bob@example.com' }).eq('id', ADA);
    expect(error.code).toBe('23505');
  });
});

describe('upsert', () => {
  it('inserts, then updates on the primary key by default', async () => {
    const first = await db.from('counters').upsert({ key: 'k', value: 1, note: 'one' }).select().single();
    expect(first.error).toBeNull();
    expect(first.data).toEqual({ key: 'k', value: 1, note: 'one' });
    const second = await db.from('counters').upsert({ key: 'k', value: 2 }).select().single();
    expect(second.error).toBeNull();
    expect(second.data).toEqual({ key: 'k', value: 2, note: 'one' });
    expect((await query('SELECT count(*)::int AS n FROM counters')).rows[0].n).toBe(1);
  });

  it('uses onConflict columns, including composite ones with spaces', async () => {
    const { data, error } = await db
      .from('books')
      .upsert({ author_id: ADA, title: 'Alpha', pages: 777 }, { onConflict: 'author_id, title' })
      .select('id, pages')
      .single();
    expect(error).toBeNull();
    expect(data).toEqual({ id: book.Alpha, pages: 777 });
    const fresh = await db.from('books').upsert({ author_id: ADA, title: 'Omega', pages: 1 }, { onConflict: 'author_id,title' }).select('title').single();
    expect(fresh.data).toEqual({ title: 'Omega' });
  });

  it('ignoreDuplicates leaves the existing row alone and returns only new rows', async () => {
    await query(`INSERT INTO counters (key, value) VALUES ('k', 5)`);
    const { data, error } = await db
      .from('counters')
      .upsert([{ key: 'k', value: 100 }, { key: 'fresh', value: 1 }], { onConflict: 'key', ignoreDuplicates: true })
      .select('key, value');
    expect(error).toBeNull();
    expect(data).toEqual([{ key: 'fresh', value: 1 }]);
    expect((await query(`SELECT value FROM counters WHERE key = 'k'`)).rows[0].value).toBe(5);
  });

  it('upserts many rows at once', async () => {
    await query(`INSERT INTO counters (key, value) VALUES ('a', 1)`);
    const { data, error, count } = await db
      .from('counters')
      .upsert([{ key: 'a', value: 10 }, { key: 'b', value: 20 }], { count: 'exact' })
      .select('key, value')
      .order('key');
    expect(error).toBeNull();
    expect(count).toBe(2);
    expect(data).toEqual([{ key: 'a', value: 10 }, { key: 'b', value: 20 }]);
  });

  it('needs onConflict on a table without a primary key, and a matching unique index', async () => {
    const noKey = await db.from('loose').upsert({ a: 1, b: 'x' });
    expect(noKey.error.code).toBe('PGRST204');
    const noIndex = await db.from('counters').upsert({ key: 'z', note: 'n' }, { onConflict: 'note' });
    expect(noIndex.error.code).toBe('42P10');
  });
});

describe('delete', () => {
  it('deletes matching rows', async () => {
    const { data, error, status } = await db.from('reviews').delete().eq('rating', 1);
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(status).toBe(204);
    expect((await query('SELECT count(*)::int AS n FROM reviews')).rows[0].n).toBe(2);
  });

  it('returns deleted rows with select(), and counts them', async () => {
    const { data, error, count } = await db.from('reviews').delete({ count: 'exact' }).eq('book_id', book.Alpha).select('rating').order('rating');
    expect(error).toBeNull();
    expect(count).toBe(2);
    expect(data).toEqual([{ rating: 3 }, { rating: 5 }]);
  });

  it('counts without returning rows', async () => {
    const { data, count } = await db.from('reviews').delete({ count: 'exact' }).gte('rating', 3);
    expect(data).toBeNull();
    expect(count).toBe(2);
  });

  it('match(), in() and or() work on deletes', async () => {
    await db.from('reviews').delete().match({ book_id: book.Alpha, rating: 5 });
    await db.from('reviews').delete().in('rating', [3]);
    expect((await query('SELECT count(*)::int AS n FROM reviews')).rows[0].n).toBe(1);
    await db.from('books').delete().or(`author_id.eq.${NOBODY},editor_id.eq.${ADA}`);
    expect((await query('SELECT title FROM books ORDER BY title')).rows.map((r) => r.title)).toEqual(['Alpha', 'Beta', 'Delta']);
  });

  it('refuses to delete every row', async () => {
    const { error } = await db.from('reviews').delete();
    expect(error.code).toBe('21000');
    expect((await query('SELECT count(*)::int AS n FROM reviews')).rows[0].n).toBe(3);
  });

  it('deleting nothing is not an error', async () => {
    const { data, error } = await db.from('reviews').delete().eq('rating', 42).select();
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});

describe('rpc', () => {
  it('scalar function → the scalar', async () => {
    const { data, error, status } = await db.rpc('add_numbers', { a: 2, b: 3 });
    expect(error).toBeNull();
    expect(data).toBe(5);
    expect(status).toBe(200);
  });

  it('uses parameter defaults when an argument is omitted or undefined', async () => {
    expect((await db.rpc('add_numbers', { a: 2 })).data).toBe(12);
    expect((await db.rpc('add_numbers', { a: 2, b: undefined })).data).toBe(12);
    expect((await db.rpc('add_numbers', { b: 1, a: '4' })).data).toBe(5);
  });

  it('scalar NULL → null', async () => {
    const { data, error } = await db.rpc('nothing_at_all');
    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  it('void function → null', async () => {
    const { data, error, status } = await db.rpc('bump_counter', { p_key: 'hits' });
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(status).toBe(204);
    await db.rpc('bump_counter', { p_key: 'hits' });
    expect((await query(`SELECT value FROM counters WHERE key = 'hits'`)).rows[0].value).toBe(2);
  });

  it('set of scalars → array of scalars', async () => {
    expect((await db.rpc('list_ratings', { p_book: book.Alpha })).data).toEqual([3, 5]);
    expect((await db.rpc('list_ratings', { p_book: book.Gamma })).data).toEqual([]);
  });

  it('set of rows → array of objects', async () => {
    const { data, error } = await db.rpc('books_by', { p_author: ADA });
    expect(error).toBeNull();
    expect(data.map((row) => row.title)).toEqual(['Alpha', 'Beta']);
    expect(data[0].meta.lang).toBe('en');
    expect(data[0].tags).toEqual(['math', 'logic']);
    expect((await db.rpc('books_by', { p_author: NOBODY })).data).toEqual([]);
  });

  it('RETURNS TABLE → array of objects, even with one column', async () => {
    expect((await db.rpc('book_titles', { p_author: BOB })).data).toEqual([{ title: 'Delta', pages: 400 }, { title: 'Gamma', pages: null }]);
    expect((await db.rpc('one_column', { p_author: BOB })).data).toEqual([{ title: 'Delta' }, { title: 'Gamma' }]);
  });

  it('filters, orders, limits and single() on a set-returning function', async () => {
    const filtered = await db.rpc('books_by', { p_author: ADA }).eq('published', true);
    expect(filtered.data.map((row) => row.title)).toEqual(['Alpha']);
    const ordered = await db.rpc('books_by', { p_author: ADA }).select('title').order('title', { ascending: false }).limit(1);
    expect(ordered.data).toEqual([{ title: 'Beta' }]);
    const single = await db.rpc('book_titles', { p_author: ADA }).eq('title', 'Beta').single();
    expect(single.data).toEqual({ title: 'Beta', pages: 250 });
    const none = await db.rpc('book_titles', { p_author: NOBODY }).single();
    expect(none.error.code).toBe('PGRST116');
    const maybe = await db.rpc('book_titles', { p_author: NOBODY }).maybeSingle();
    expect(maybe.data).toBeNull();
    expect(maybe.error).toBeNull();
  });

  it('single row (composite or OUT parameters) → object, with or without single()', async () => {
    const row = await db.rpc('first_book', { p_author: BOB });
    expect(row.error).toBeNull();
    expect(row.data.title).toBe('Gamma');
    const out = await db.rpc('totals', { p_author: ADA });
    expect(out.data).toEqual({ book_count: 2, page_count: 350 });
    const single = await db.rpc('totals', { p_author: ADA }).single();
    expect(single.data).toEqual({ book_count: 2, page_count: 350 });
  });

  it('json-returning function → the JSON value', async () => {
    const { data } = await db.rpc('author_summary', { p_author: ADA });
    expect(data).toEqual({ books: 2, pages: 350 });
    expect((await db.rpc('author_summary', { p_author: ADA }).single()).data).toEqual({ books: 2, pages: 350 });
  });

  it('passes objects, arrays, dates and booleans to the right parameter types', async () => {
    const { data, error } = await db.rpc('echo_args', {
      p_json: [{ a: 1 }, 'two'],
      p_ids: [ADA, BOB],
      p_tags: ['x', 'y, z', 'q"uote'],
      p_when: new Date('2025-01-02T03:04:05Z'),
      p_flag: true,
    });
    expect(error).toBeNull();
    expect(data).toEqual({
      json: [{ a: 1 }, 'two'],
      json_type: 'array',
      ids: 2,
      tags: ['x', 'y, z', 'q"uote'],
      when: '2025-01-02T03:04:05+00:00',
      flag: true,
    });
    const asObject = await db.rpc('echo_args', { p_json: { k: 'v' }, p_ids: [], p_tags: [], p_when: '2025-01-02T03:04:05Z', p_flag: false });
    expect(asObject.data.json_type).toBe('object');
    const asString = await db.rpc('echo_args', { p_json: 'just text', p_ids: [], p_tags: [], p_when: null, p_flag: null });
    expect(asString.data).toMatchObject({ json: 'just text', json_type: 'string', when: null, flag: null });
  });

  it('reports an unknown function or wrong parameters as PGRST202', async () => {
    const missing = await db.rpc('no_such_function', { a: 1 });
    expect(missing.data).toBeNull();
    expect(missing.error.code).toBe('PGRST202');
    expect(missing.status).toBe(404);
    const wrongArgs = await db.rpc('add_numbers', { x: 1 });
    expect(wrongArgs.error.code).toBe('PGRST202');
    const missingRequired = await db.rpc('add_numbers', { b: 1 });
    expect(missingRequired.error.code).toBe('PGRST202');
  });

  it('reports an exception raised by the function', async () => {
    const { data, error } = await db.rpc('always_fails');
    expect(data).toBeNull();
    expect(error).toMatchObject({ code: 'P0001', message: 'nope', details: 'the detail', hint: 'the hint' });
  });

  it('sees a function created after an earlier miss', async () => {
    await query('DROP FUNCTION IF EXISTS made_later()');
    expect((await db.rpc('made_later')).error.code).toBe('PGRST202');
    await query(`CREATE FUNCTION made_later() RETURNS text LANGUAGE sql AS $$ SELECT 'here' $$`);
    expect((await db.rpc('made_later')).data).toBe('here');
  });
});

describe('transactions', () => {
  it('commits what tx.from() wrote', async () => {
    const result = await withTransaction(async (tx) => {
      const inserted = await tx.from('counters').insert({ key: 'tx', value: 1 }).select().single();
      expect(inserted.error).toBeNull();
      const updated = await tx.from('counters').update({ value: 2 }).eq('key', 'tx').select('value').single();
      // Raw SQL and the helper share the transaction.
      const raw = await tx.query(`SELECT value FROM counters WHERE key = 'tx'`);
      expect(raw.rows[0].value).toBe(2);
      // Not visible outside until commit.
      const outside = await db.from('counters').select('*').eq('key', 'tx');
      expect(outside.data).toEqual([]);
      return updated.data.value;
    });
    expect(result).toBe(2);
    expect((await db.from('counters').select('value').eq('key', 'tx').single()).data).toEqual({ value: 2 });
  });

  it('rolls everything back when the callback throws', async () => {
    await expect(withTransaction(async (tx) => {
      await tx.from('counters').insert({ key: 'gone', value: 1 });
      await tx.rpc('bump_counter', { p_key: 'gone-too' });
      await tx.query(`INSERT INTO counters (key) VALUES ('raw-gone')`);
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect((await db.from('counters').select('*', { count: 'exact', head: true })).count).toBe(0);
  });

  it('a failed tx.from() call returns its error and leaves the transaction usable', async () => {
    await withTransaction(async (tx) => {
      await tx.from('counters').insert({ key: 'dup', value: 1 });
      const duplicate = await tx.from('counters').insert({ key: 'dup', value: 2 });
      expect(duplicate.error.code).toBe('23505');
      const missing = await tx.from('counters').select('*').eq('key', 'nope').single();
      expect(missing.error.code).toBe('PGRST116');
      const after = await tx.from('counters').upsert({ key: 'dup', value: 3 }).select('value').single();
      expect(after.error).toBeNull();
      expect(after.data.value).toBe(3);
    });
    expect((await db.from('counters').select('value').eq('key', 'dup').single()).data.value).toBe(3);
  });

  it('rolls back when the caller rethrows a helper error', async () => {
    await expect(withTransaction(async (tx) => {
      await tx.from('counters').insert({ key: 'first', value: 1 });
      const { error } = await tx.from('counters').insert({ key: 'first', value: 2 });
      if (error) throw error;
    })).rejects.toMatchObject({ code: '23505' });
    expect((await db.from('counters').select('*').eq('key', 'first')).data).toEqual([]);
  });

  it('supports embedded selects and rpc inside a transaction', async () => {
    const out = await withTransaction(async (tx) => {
      await tx.from('reviews').insert({ book_id: book.Gamma, reviewer_id: ADA, rating: 2 });
      const { data } = await tx.from('books').select('title, reviews(rating)').eq('title', 'Gamma').single();
      const ratings = await tx.rpc('list_ratings', { p_book: book.Gamma });
      return { data, ratings: ratings.data };
    });
    expect(out).toEqual({ data: { title: 'Gamma', reviews: [{ rating: 2 }] }, ratings: [2] });
  });

  it('does not leave from/rpc on the pooled client', async () => {
    let seen;
    await withTransaction(async (tx) => {
      seen = tx;
      expect(typeof tx.from).toBe('function');
    });
    expect(seen.from).toBeUndefined();
    expect(seen.rpc).toBeUndefined();
  });
});

describe('connections', () => {
  const backendPid = async () => (await query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

  it('keeps the connection after an ordinary statement error', async () => {
    const before = await backendPid();
    const total = getPool().totalCount;
    const duplicate = await db.from('counters').insert({ key: 'conn', value: 1 }).then(() => db.from('counters').insert({ key: 'conn', value: 1 }));
    expect(duplicate.error.code).toBe('23505');
    await expect(query('SELECT * FROM no_such_table')).rejects.toMatchObject({ code: '42P01' });
    expect(await backendPid()).toBe(before);
    expect(getPool().totalCount).toBe(total);
  });

  it('discards a connection that a statement left inside a transaction', async () => {
    const before = await backendPid();
    await query('BEGIN');
    // The stray transaction did not reach the next caller: its connection is gone.
    const { rows } = await query('SELECT pg_backend_pid() AS pid, txid_current_if_assigned() AS tx');
    expect(rows[0].pid).not.toBe(before);
    expect(rows[0].tx).toBeNull();
    await expect(query("BEGIN; SELECT 1/0")).rejects.toMatchObject({ code: '22012' });
    expect((await query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
  });
});

describe('things this helper is not', () => {
  it('has no storage or auth API and says where to look', () => {
    expect(() => db.storage).toThrow(/server\/storage/);
    expect(() => db.auth).toThrow(/Better Auth/);
  });
});
