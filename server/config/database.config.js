import {
  db,
  getPool,
  closePool,
  checkDatabase,
  withTransaction as runInTransaction,
  isTransientDbError,
} from '../db/index.js';

/**
 * Thin compatibility layer over server/db. The pool is created lazily from
 * DATABASE_URL, so "initialising" only reports whether the database answers:
 * an unreachable database must not stop the process from starting.
 */
export function initializeDatabase() {
  if (!process.env.DATABASE_URL) {
    console.error('[Database] DATABASE_URL is not set; database requests will fail until it is configured');
    return db;
  }
  checkDatabase().then((result) => {
    if (result.ok) console.log('[Database] Connected');
    else console.error('[Database] Not reachable yet (will keep retrying on demand):', result.error);
  });
  return db;
}

// Get database client
export function getDatabase() {
  return db;
}

// Execute query with retry logic (only transient failures are worth retrying)
export async function executeQuery(queryFn, retries = 3) {
  let lastError = null;

  for (let i = 0; i < retries; i++) {
    try {
      return await queryFn();
    } catch (error) {
      lastError = error;
      console.error(`[Database] Query failed (attempt ${i + 1}/${retries}):`, error.message);
      if (!isTransientDbError(error)) break;

      // Wait before retry with exponential backoff
      if (i < retries - 1) {
        await new Promise(resolve => setTimeout(resolve, Math.pow(2, i) * 1000));
      }
    }
  }

  throw lastError;
}

/**
 * Transaction wrapper. `operations` receives a transaction-bound helper with
 * the same `from()` / `rpc()` shape as the database client, plus `query()`.
 */
export async function withTransaction(operations) {
  return runInTransaction(operations);
}

// Monitor pool health
export async function getPoolStats() {
  try {
    const pool = getPool();
    return {
      activeConnections: pool.totalCount - pool.idleCount,
      idleConnections: pool.idleCount,
      totalConnections: pool.totalCount,
      waitingRequests: pool.waitingCount
    };
  } catch (error) {
    console.error('[Database] Failed to get pool stats:', error.message);
    return null;
  }
}

// Graceful shutdown
export async function closeDatabase() {
  console.log('[Database] Closing connections...');
  await closePool();
}

// Health check
export async function checkHealth() {
  const start = Date.now();
  const result = await checkDatabase();
  return {
    healthy: result.ok,
    responseTime: Date.now() - start,
    error: result.ok ? undefined : result.error
  };
}
