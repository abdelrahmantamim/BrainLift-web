import { getPool, query, connect, closePool as closeSharedPool } from '../db/index.js';

// Compatibility handle for code that imports a `pool` object. There is exactly
// one PostgreSQL pool in the process (server/db/index.js); this object only
// forwards to it, so importing it never opens a second set of connections.
// New code should import `query` / `withTransaction` from '../db/index.js'.
const pool = {
  query(text, params) {
    return query(text, params);
  },
  connect() {
    return connect();
  },
  on(event, listener) {
    getPool().on(event, listener);
    return pool;
  },
  end() {
    return closeSharedPool();
  },
  get totalCount() { return getPool().totalCount; },
  get idleCount() { return getPool().idleCount; },
  get waitingCount() { return getPool().waitingCount; },
};

export async function closePool() {
  await closeSharedPool();
}

export default pool;
