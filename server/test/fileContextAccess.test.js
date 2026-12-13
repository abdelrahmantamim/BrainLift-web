/**
 * ownFileContext: the file ids a Tutor request names are checked against the
 * files the signed-in student owns before any text is read for them.
 *
 * The fake database below holds rows and really applies the filters it is
 * given, so "owned" is decided by the query the helper sends, not by the test.
 */
import { describe, expect, it } from 'vitest';
import { FILE_CONTEXT_DENIED, ownFileContext } from '../utils/fileContextAccess.js';
import { DbUnavailableError, isTransientDbError } from '../db/errors.js';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const MINE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MINE_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const THEIRS_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const THEIRS_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const NOBODYS = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

const ROWS = [
  { id: MINE_1, user_id: ME, name: 'mine-1.pdf' },
  { id: MINE_2, user_id: ME, name: 'mine-2.pdf' },
  { id: THEIRS_1, user_id: OTHER, name: 'theirs-1.pdf' },
  { id: THEIRS_2, user_id: OTHER, name: 'theirs-2.pdf' },
];

/**
 * A table helper that records every query and answers it from `rows`.
 * `fail` replaces the answer: an `{ error }` result, or a function that throws.
 */
function fakeDb({ rows = ROWS, fail } = {}) {
  const queries = [];
  const db = {
    queries,
    from(table) {
      const query = { table, columns: null, eq: {}, in: {} };
      const chain = {
        select(columns) { query.columns = columns; return chain; },
        eq(column, value) { query.eq[column] = value; return chain; },
        in(column, values) { query.in[column] = [...values]; return chain; },
        then(resolve, reject) {
          queries.push(query);
          return Promise.resolve().then(() => {
            if (typeof fail === 'function') return fail(query);
            if (fail) return fail;
            const data = rows
              .filter((row) => Object.entries(query.eq).every(([column, value]) => row[column] === value))
              .filter((row) => Object.entries(query.in).every(([column, values]) => values.includes(row[column])))
              .map((row) => ({ id: row.id }));
            return { data, error: null };
          }).then(resolve, reject);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('ownFileContext', () => {
  it('returns no context, and asks the database nothing, when the request carries none', async () => {
    for (const requested of [undefined, null]) {
      const db = fakeDb();
      expect(await ownFileContext(db, requested, ME)).toEqual({ context: null, denied: false });
      expect(db.queries).toEqual([]);
    }
  });

  it('treats anything that is not an object as no context', async () => {
    for (const requested of ['a string', MINE_1, THEIRS_1, 42, 0, true, false, '']) {
      const db = fakeDb();
      expect(await ownFileContext(db, requested, ME)).toEqual({ context: null, denied: false });
      expect(db.queries).toEqual([]);
    }
  });

  it('keeps a single file the student owns', async () => {
    const db = fakeDb();
    const requested = { id: MINE_1, name: 'mine-1.pdf' };
    const result = await ownFileContext(db, requested, ME);

    expect(result).toEqual({ context: { id: MINE_1, name: 'mine-1.pdf' }, denied: false });
    expect(result.context).not.toBe(requested); // a copy: the request is left as it was
    expect(db.queries).toEqual([{ table: 'files', columns: 'id', eq: { user_id: ME }, in: { id: [MINE_1] } }]);
  });

  it("denies a single file that is someone else's, and one that does not exist", async () => {
    for (const id of [THEIRS_1, NOBODYS]) {
      const db = fakeDb();
      expect(await ownFileContext(db, { id, name: 'theirs-1.pdf' }, ME)).toEqual({ context: null, denied: true });
      expect(db.queries).toHaveLength(1);
      expect(db.queries[0].eq).toEqual({ user_id: ME });
    }
  });

  it('denies a single file whose id is not a UUID without sending that id to the database', async () => {
    const badIds = [
      'not-a-uuid', '', ' ', `${MINE_1} `, `${MINE_1}'; DROP TABLE files; --`, `multiple-${Date.now()}`,
      '*', '%', 0, 42, false, true, {}, { id: MINE_1 }, [MINE_1], [],
    ];
    for (const id of badIds) {
      const db = fakeDb();
      expect(await ownFileContext(db, { id, name: 'x.pdf' }, ME)).toEqual({ context: null, denied: true });
      expect(db.queries).toEqual([]);
    }
  });

  it('does not deny a context that names no file at all', async () => {
    for (const requested of [{}, { name: 'only-a-name.pdf' }, { id: null, name: 'x' }, { id: undefined }]) {
      const db = fakeDb();
      const result = await ownFileContext(db, requested, ME);
      expect(result.denied).toBe(false);
      expect(result.context).toEqual(requested);
      expect(db.queries).toEqual([]);
    }
  });

  it('keeps only the owned files of a multiple-file context, in the order they were given', async () => {
    const db = fakeDb();
    const requested = {
      id: 'multiple-1700000000000',
      type: 'multiple',
      name: 'four files',
      files: [
        { id: MINE_2, name: 'second of mine' },
        { id: THEIRS_1, name: 'theirs' },
        { id: MINE_1, name: 'first of mine' },
        { id: NOBODYS, name: 'gone' },
        { id: THEIRS_2, name: 'also theirs' },
      ],
    };
    const before = JSON.parse(JSON.stringify(requested));

    const result = await ownFileContext(db, requested, ME);

    expect(result.denied).toBe(false);
    expect(result.context).toEqual({
      id: 'multiple-1700000000000',
      type: 'multiple',
      name: 'four files',
      files: [{ id: MINE_2, name: 'second of mine' }, { id: MINE_1, name: 'first of mine' }],
    });
    expect(requested).toEqual(before);
    // One query, for every id at once, restricted to this student.
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0].eq).toEqual({ user_id: ME });
    expect([...db.queries[0].in.id].sort()).toEqual([MINE_1, MINE_2, THEIRS_1, THEIRS_2, NOBODYS].sort());
  });

  it("leaves a multiple-file context empty, not denied, when none of its files are the student's", async () => {
    const db = fakeDb();
    const result = await ownFileContext(db, { type: 'multiple', files: [{ id: THEIRS_1, name: 'a' }, { id: THEIRS_2, name: 'b' }] }, ME);
    expect(result).toEqual({ context: { type: 'multiple', files: [] }, denied: false });
  });

  it('keeps only the owned files of a folder context', async () => {
    const db = fakeDb();
    const requested = {
      id: NOBODYS, // the folder's own id, not a file
      type: 'folder',
      name: 'Biology',
      fileCount: 3,
      processedFiles: [
        { id: THEIRS_1, name: 'theirs', status: 'processed' },
        { id: MINE_1, name: 'mine', status: 'processed' },
        { id: MINE_2, name: 'mine too', status: 'already_processed' },
      ],
    };

    const result = await ownFileContext(db, requested, ME);

    expect(result.denied).toBe(false);
    expect(result.context).toEqual({
      id: NOBODYS,
      type: 'folder',
      name: 'Biology',
      fileCount: 3,
      processedFiles: [
        { id: MINE_1, name: 'mine', status: 'processed' },
        { id: MINE_2, name: 'mine too', status: 'already_processed' },
      ],
    });
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0].eq).toEqual({ user_id: ME });
  });

  it('filters both lists when a context carries files and processedFiles together', async () => {
    const db = fakeDb();
    const result = await ownFileContext(db, {
      type: 'folder',
      files: [{ id: THEIRS_1 }, { id: MINE_1 }],
      processedFiles: [{ id: MINE_2, status: 'processed' }, { id: THEIRS_2, status: 'processed' }],
    }, ME);
    expect(result.context.files).toEqual([{ id: MINE_1 }]);
    expect(result.context.processedFiles).toEqual([{ id: MINE_2, status: 'processed' }]);
  });

  it('drops list entries that are not files, and never sends their ids to the database', async () => {
    const db = fakeDb();
    const result = await ownFileContext(db, {
      type: 'multiple',
      files: [null, undefined, 'a string', 7, {}, { id: 'not-a-uuid' }, { id: { $ne: null } }, { id: [THEIRS_1] }, { id: MINE_1, name: 'kept' }],
    }, ME);
    expect(result).toEqual({ context: { type: 'multiple', files: [{ id: MINE_1, name: 'kept' }] }, denied: false });
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0].in.id).toEqual([MINE_1]);

    const nothingValid = fakeDb();
    expect(await ownFileContext(nothingValid, { type: 'multiple', files: [{ id: 'x' }, null] }, ME))
      .toEqual({ context: { type: 'multiple', files: [] }, denied: false });
    expect(nothingValid.queries).toEqual([]);
  });

  it("still checks the single id when a context only looks like a list (no list of files with it)", async () => {
    // type says "multiple"/"folder" but there is no list: the handlers would read `id` as a file.
    for (const requested of [
      { type: 'multiple', id: THEIRS_1 },
      { type: 'folder', id: THEIRS_1 },
      { type: 'folder', id: THEIRS_1, files: [{ id: MINE_1 }] },
      { type: 'multiple', id: THEIRS_1, processedFiles: [{ id: MINE_1, status: 'processed' }] },
      { type: 'something-else', id: THEIRS_1, files: [{ id: MINE_1 }] },
    ]) {
      expect(await ownFileContext(fakeDb(), requested, ME)).toEqual({ context: null, denied: true });
    }
    // The same shapes with the student's own file are allowed, with foreign list entries removed.
    const own = await ownFileContext(fakeDb(), { type: 'something-else', id: MINE_1, files: [{ id: THEIRS_1 }, { id: MINE_2 }] }, ME);
    expect(own).toEqual({ context: { type: 'something-else', id: MINE_1, files: [{ id: MINE_2 }] }, denied: false });
  });

  it('throws a database error instead of reading it as "no files"', async () => {
    const failure = Object.assign(new Error('relation "files" does not exist'), { code: '42P01' });
    const shapes = [
      { id: MINE_1 },
      { type: 'multiple', files: [{ id: MINE_1 }] },
      { type: 'folder', processedFiles: [{ id: MINE_1, status: 'processed' }] },
    ];
    for (const requested of shapes) {
      // as the `error` of a result…
      await expect(ownFileContext(fakeDb({ fail: { data: null, error: failure } }), requested, ME)).rejects.toBe(failure);
      // …with rows next to it…
      await expect(ownFileContext(fakeDb({ fail: { data: [{ id: MINE_1 }], error: failure } }), requested, ME)).rejects.toBe(failure);
      // …or thrown by the database layer itself.
      await expect(ownFileContext(fakeDb({ fail: () => { throw failure; } }), requested, ME)).rejects.toBe(failure);
    }
  });

  it('lets "the database is unreachable" through as itself (the caller answers 503, not 404)', async () => {
    const outage = new DbUnavailableError();
    const asResult = ownFileContext(fakeDb({ fail: { data: null, error: outage, status: 503 } }), { id: MINE_1 }, ME);
    await expect(asResult).rejects.toBe(outage);
    await expect(asResult).rejects.toBeInstanceOf(DbUnavailableError);
    await expect(asResult).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true });

    const thrown = ownFileContext(fakeDb({ fail: () => { throw outage; } }), { type: 'multiple', files: [{ id: MINE_1 }] }, ME);
    await expect(thrown).rejects.toBe(outage);

    // The plain-object form the table helper returns during an outage stays recognisable too.
    const envelope = { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true };
    const rejected = await ownFileContext(fakeDb({ fail: { data: null, error: envelope } }), { id: THEIRS_1 }, ME).catch((error) => error);
    expect(rejected).toBe(envelope);
    expect(isTransientDbError(rejected)).toBe(true);
  });

  it('always restricts the query to the given user, whoever that is', async () => {
    const shapes = [
      { id: MINE_1 },
      { id: THEIRS_1 },
      { type: 'multiple', files: [{ id: MINE_1 }, { id: THEIRS_1 }] },
      { type: 'folder', processedFiles: [{ id: MINE_1, status: 'processed' }, { id: THEIRS_1, status: 'processed' }] },
      { id: MINE_1, files: [{ id: THEIRS_2 }] },
    ];
    for (const userId of [ME, OTHER]) {
      for (const requested of shapes) {
        const db = fakeDb();
        await ownFileContext(db, requested, userId);
        expect(db.queries).toHaveLength(1);
        expect(db.queries[0].table).toBe('files');
        expect(db.queries[0].eq).toEqual({ user_id: userId });
        expect(db.queries[0].columns).toBe('id');
      }
    }

    // The same request gives each student only their own files.
    const mixed = { type: 'multiple', files: [{ id: MINE_1 }, { id: THEIRS_1 }] };
    expect((await ownFileContext(fakeDb(), mixed, ME)).context.files).toEqual([{ id: MINE_1 }]);
    expect((await ownFileContext(fakeDb(), mixed, OTHER)).context.files).toEqual([{ id: THEIRS_1 }]);
    expect((await ownFileContext(fakeDb(), { id: MINE_1 }, OTHER)).denied).toBe(true);
  });

  it('owns nothing when no user is given', async () => {
    for (const userId of [undefined, null]) {
      const db = fakeDb();
      expect(await ownFileContext(db, { id: MINE_1 }, userId)).toEqual({ context: null, denied: true });
      const list = await ownFileContext(db, { type: 'multiple', files: [{ id: MINE_1 }, { id: THEIRS_1 }] }, userId);
      expect(list.context.files).toEqual([]);
      for (const query of db.queries) expect(query.eq).toEqual({ user_id: userId });
    }
  });

  it('exports the 404 body the routes answer with', () => {
    expect(FILE_CONTEXT_DENIED).toEqual({
      error: { message: expect.any(String), code: 'FILE_NOT_FOUND' },
    });
  });
});
