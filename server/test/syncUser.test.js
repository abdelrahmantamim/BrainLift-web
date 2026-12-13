import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DbUnavailableError } from '../db/errors.js';

let failure = null;
const query = vi.fn(async () => {
  if (failure) throw failure;
  return { rows: [], rowCount: 1 };
});
vi.mock('../db/index.js', async (importOriginal) => ({ ...(await importOriginal()), query }));

const { ensureProfile, insertProfileIfMissing, forgetEnsuredProfile } = await import('../middleware/syncUser.middleware.js');

const USER_ID = '0b9f3c52-6c1e-4a51-9d2f-1f5f2f6f7a10';

function run(req) {
  return new Promise((resolve) => {
    const headers = {};
    const res = {
      statusCode: 200,
      headersSent: false,
      set(name, value) { headers[name.toLowerCase()] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body, headers, nexted: false, req }); },
    };
    ensureProfile(req, res, () => resolve({ statusCode: 200, nexted: true, req }));
  });
}

beforeEach(() => {
  failure = null;
  query.mockClear();
  forgetEnsuredProfile();
});

describe('ensureProfile', () => {
  it('does nothing when there is no authenticated user', async () => {
    const out = await run({});
    expect(out.nexted).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('costs no query when the session lookup already found the profile', async () => {
    const out = await run({ user: { id: USER_ID, email: 'u@example.com' }, profileExists: true });
    expect(out.nexted).toBe(true);
    expect(out.req.userId).toBe(USER_ID);
    expect(query).not.toHaveBeenCalled();
  });

  it('inserts the missing profile under the user id itself — no mapping, no second id', async () => {
    const out = await run({ user: { id: USER_ID, email: 'u@example.com', name: 'Uma' }, profileExists: false });

    expect(out.nexted).toBe(true);
    expect(out.req.userId).toBe(USER_ID);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO profiles/);
    expect(sql).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
    expect(sql).not.toMatch(/auth_id_mapping|\busers\b/);
    expect(params.slice(0, 3)).toEqual([USER_ID, 'u@example.com', 'Uma']);
  });

  it('returns 503 (retryable) when the database is unreachable instead of inventing an identity', async () => {
    failure = new DbUnavailableError();
    const out = await run({ user: { id: USER_ID, email: 'u@example.com' }, profileExists: false });

    expect(out.nexted).toBe(false);
    expect(out.statusCode).toBe(503);
    expect(out.headers['retry-after']).toBe('5');
    expect(out.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  });

  it('returns 500 for any other failure and does not let the request continue', async () => {
    failure = new Error('relation "profiles" does not exist');
    const out = await run({ user: { id: USER_ID, email: 'u@example.com' }, profileExists: false });
    expect(out.nexted).toBe(false);
    expect(out.statusCode).toBe(500);
    expect(out.body.error.code).toBe('PROFILE_ERROR');
  });

  it('remembers a profile it has ensured, but a fresh "missing" from the session lookup wins', async () => {
    const request = () => ({ user: { id: USER_ID, email: 'u@example.com' } });
    await run(request());
    await run(request());
    expect(query).toHaveBeenCalledTimes(1);

    await run({ ...request(), profileExists: false });
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('insertProfileIfMissing', () => {
  it('leaves the study level unset when told to (new Google/Apple accounts)', async () => {
    await insertProfileIfMissing({ id: USER_ID, email: 'u@example.com', name: 'Uma', studentType: null });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/student_type/);
    expect(params.at(-1)).toBeNull();
  });

  it('does not mention the study level when none is given, and runs on a transaction client when passed one', async () => {
    const client = { query: vi.fn(async () => ({ rowCount: 1 })) };
    await insertProfileIfMissing({ id: USER_ID, email: 'u@example.com', name: 'Uma' }, client);
    expect(query).not.toHaveBeenCalled();
    expect(client.query.mock.calls[0][0]).not.toMatch(/student_type/);
  });
});
