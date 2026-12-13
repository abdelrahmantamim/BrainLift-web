/**
 * The server's single PostgreSQL connection pool.
 *
 * Everything that talks to the database goes through this module: plain SQL
 * with `query()` / `withTransaction()`, or the table helper exported as `db`
 * (see ./queryBuilder.js). The database is any PostgreSQL reachable through
 * DATABASE_URL — nothing here is specific to a hosting provider.
 */
import pg from 'pg';
import { createDb } from './queryBuilder.js';
import { DbUnavailableError, DbQueryError, isTransientDbError, toDbError } from './errors.js';
import { noteDbUnavailable } from './http.js';

export { DbUnavailableError, DbQueryError, isTransientDbError };

let pool = null;

function createPool(connectionString) {
  const created = new pg.Pool({
    connectionString,
    max: Number(process.env.DATABASE_POOL_MAX || 20),
    // How long an unused connection is kept. 0 keeps them for good, which
    // suits a host where opening a connection is slow.
    idleTimeoutMillis: Number(process.env.DATABASE_POOL_IDLE_TIMEOUT_MS || 30_000),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS || 5_000),
    ssl: resolveSsl(connectionString),
    // Timestamps leave the database as text (row_to_json); pin every session
    // to UTC so they read `…+00:00` whatever the server's own time zone is.
    onConnect: (client) => client.query("SET TIME ZONE 'UTC'"),
  });
  // An idle client losing its connection emits 'error' on the pool. Without a
  // listener that is an unhandled 'error' event and kills the process.
  created.on('error', (error) => {
    console.error('[db] idle client error (connection will be replaced):', error.message);
  });
  // A checked-out client can lose its connection between two statements of a
  // transaction; pg then emits 'error' on the client itself. The statement in
  // flight (or the next one) rejects, which is how callers learn about it —
  // the event only needs to not be unhandled.
  created.on('connect', (client) => {
    client.on('error', (error) => {
      console.error('[db] client connection error:', error.message);
    });
  });
  return created;
}

function resolveSsl(connectionString) {
  const mode = process.env.DATABASE_SSL;
  if (mode === 'disable' || mode === 'false') return false;
  if (mode === 'require' || mode === 'true') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  // No explicit setting: local databases never use TLS; honour sslmode in the URL otherwise.
  if (/sslmode=(require|verify-ca|verify-full)/.test(connectionString || '')) return { rejectUnauthorized: false };
  return undefined;
}

/** The shared pool, created on first use from DATABASE_URL. */
export function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is not set');
    }
    pool = createPool(process.env.DATABASE_URL);
  }
  return pool;
}

/** Point the module at a specific database (tests, scripts). Closes any previous pool. */
export async function configureDatabase({ connectionString, pool: providedPool } = {}) {
  if (pool) await pool.end().catch(() => {});
  pool = providedPool ?? createPool(connectionString);
  db.clearSchemaCache();
  Object.assign(reachability, { ok: null, since: null, checkedAt: 0, error: null });
  return pool;
}

export async function closePool() {
  if (!pool) return;
  const closing = pool;
  pool = null;
  db.clearSchemaCache();
  await closing.end().catch(() => {});
}

// Last known reachability, for health endpoints. Updated by every statement
// that goes through query() and by checkDatabase(); never blocks a request.
const reachability = { ok: null, since: null, checkedAt: 0, error: null };

function note(ok, error) {
  if (reachability.ok !== ok) {
    reachability.since = new Date().toISOString();
    if (ok === false) console.error('[db] database is unreachable:', error?.message || error);
    else if (reachability.ok === false) console.log('[db] database is reachable again');
  }
  reachability.ok = ok;
  reachability.error = ok ? null : (error?.message || String(error));
  reachability.checkedAt = Date.now();
}

/**
 * What is currently known about the database, without waiting for it:
 * `{ ok: true | false | null, since, checkedAt, error }` (`null` = not tried yet).
 * When the answer is older than `maxAgeMs` a probe is started in the background.
 */
export function databaseStatus({ maxAgeMs = 5_000 } = {}) {
  if (Date.now() - reachability.checkedAt > maxAgeMs) checkDatabase();
  return { ...reachability };
}

/**
 * Normalise a driver error. An unreachable database becomes DbUnavailableError
 * and is recorded, both for health reporting and for the request in progress
 * (see dbOutageGuard in ./http.js).
 */
function classify(error) {
  const wrapped = toDbError(error);
  if (wrapped instanceof DbUnavailableError) {
    note(false, error);
    noteDbUnavailable();
  }
  return wrapped;
}

/** Run one statement. Throws DbUnavailableError when the database cannot be reached. */
export async function query(text, params) {
  let client;
  try {
    client = await getPool().connect();
  } catch (error) {
    throw classify(error);
  }
  let failure;
  try {
    const result = await client.query(text, params);
    if (reachability.ok !== true) note(true);
    else reachability.checkedAt = Date.now();
    return result;
  } catch (error) {
    failure = error;
    throw classify(error);
  } finally {
    client.release((await mustDiscard(client, failure)) ? (failure || true) : undefined);
  }
}

/**
 * pool.query() discards the connection after ANY failed statement. A
 * constraint violation leaves the session perfectly usable, and reconnecting
 * costs a round of TLS + authentication — so the connection is thrown away
 * only when it is broken, or when the statement left the session inside a
 * transaction (which must not reach the next caller).
 */
async function mustDiscard(client, failure) {
  if (failure) {
    if (isTransientDbError(failure)) return true;
    // The error arrives before the server reports the session's state, so ask:
    // this fails if the session is stuck in an aborted transaction.
    try {
      await client.query('SELECT 1');
    } catch {
      return true;
    }
  }
  const status = client.getTransactionStatus?.();
  return status != null && status !== 'I';
}

/**
 * Check a client out of the shared pool (for code that needs a session:
 * advisory locks, LISTEN, hand-written transactions). The caller must
 * `release()` it. Prefer `withTransaction()`.
 */
export async function connect() {
  try {
    return await getPool().connect();
  } catch (error) {
    throw classify(error);
  }
}

/**
 * Run `fn(tx)` inside a transaction. Commits when it resolves, rolls back
 * when it throws. `tx` is the pg client (`tx.query(text, params)`) with the
 * table helper bound to the same transaction: `tx.from('t')…`, `tx.rpc(...)`.
 * A failed `tx.from(...)` call resolves to `{ error }` like `db.from(...)`
 * does and leaves the transaction usable (it runs inside a savepoint); throw
 * to roll the whole transaction back.
 */
export async function withTransaction(fn) {
  const client = await connect();
  let broken = null;
  try {
    await client.query('BEGIN');
    const bound = createDb(
      async (text, params) => {
        try {
          return await client.query(text, params);
        } catch (error) {
          throw classify(error);
        }
      },
      { savepoints: true, schemaCache: db.schemaCache },
    );
    client.from = bound.from;
    client.rpc = bound.rpc;
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    const wrapped = classify(error);
    await client.query('ROLLBACK').catch((rollbackError) => {
      if (isTransientDbError(rollbackError)) broken = rollbackError;
    });
    if (wrapped instanceof DbUnavailableError) broken = broken || error;
    throw wrapped;
  } finally {
    delete client.from;
    delete client.rpc;
    // A client whose connection died must be destroyed, not handed to the next caller.
    client.release(broken || undefined);
  }
}

/**
 * Table helper on the shared pool: `db.from('t').select()…`, `db.rpc('fn', args)`.
 * Resolves to `{ data, error, count, status }` and never throws for query errors.
 */
export const db = createDb((text, params) => query(text, params));

let probe = null;

/** Cheap liveness probe for health endpoints. Never throws; concurrent calls share one probe. */
export function checkDatabase() {
  if (!probe) {
    probe = (async () => {
      try {
        await getPool().query('SELECT 1');
        note(true);
        return { ok: true };
      } catch (error) {
        note(false, error);
        return { ok: false, transient: isTransientDbError(error), error: error.message };
      } finally {
        probe = null;
      }
    })();
  }
  return probe;
}
