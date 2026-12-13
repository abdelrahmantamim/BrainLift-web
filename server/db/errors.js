/**
 * Database error types shared by the pool (index.js) and the table helper
 * (queryBuilder.js). Kept in their own module so neither has to import the other.
 */

export const UNAVAILABLE_MESSAGE = 'The service is temporarily unavailable. Please try again.';

/** PostgreSQL / network error codes that mean "the database is unreachable right now". */
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  '08000', '08001', '08003', '08004', '08006', '08007', '08P01', // connection exceptions
  '57P01', '57P02', '57P03', // admin shutdown, crash shutdown, cannot connect now
  '53300', // too many connections
]);

const TRANSIENT_MESSAGES = [
  'Connection terminated',
  'connection terminated',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error',
  'Client was closed and is not queryable',
  'the database system is starting up',
  'the database system is shutting down',
  'the database system is in recovery mode',
  'Cannot use a pool after calling end',
];

/** Thrown (and mapped to HTTP 503 + Retry-After) when the database is temporarily unreachable. */
export class DbUnavailableError extends Error {
  constructor(message = UNAVAILABLE_MESSAGE, options) {
    super(message, options);
    this.name = 'DbUnavailableError';
    this.code = 'SERVICE_UNAVAILABLE';
    this.status = 503;
    this.retryable = true;
  }
}

/** True when the error means the database could not be reached, as opposed to a bad query. */
export function isTransientDbError(error) {
  if (!error) return false;
  if (error instanceof DbUnavailableError) return true;
  if (error.code === 'SERVICE_UNAVAILABLE' && error.retryable === true) return true;
  if (error.code && TRANSIENT_CODES.has(String(error.code))) return true;
  const message = String(error.message || '');
  if (TRANSIENT_MESSAGES.some((fragment) => message.includes(fragment))) return true;
  if (error.cause && error.cause !== error) return isTransientDbError(error.cause);
  if (Array.isArray(error.errors)) return error.errors.some(isTransientDbError); // AggregateError from dual-stack connects
  return false;
}

/** Wrap a raw driver error: transient ones become DbUnavailableError, everything else passes through. */
export function toDbError(error) {
  if (error instanceof DbUnavailableError) return error;
  return isTransientDbError(error) ? new DbUnavailableError(undefined, { cause: error }) : error;
}

/**
 * The `error` of a table-helper result: `{ message, code, details, hint }`
 * where `code` is the PostgreSQL SQLSTATE (or a PGRST* code for result-shape
 * errors such as "no row for single()"). It is a real Error so `throw error`
 * keeps a stack, and it deliberately has no `status`: a failed query that a
 * route rethrows is a 500, not whatever the query layer would have called it.
 */
export class DbQueryError extends Error {
  constructor({ message, code = null, details = null, hint = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DbQueryError';
    // Own enumerable property so `res.json({ error })` and logs include the text.
    Object.defineProperty(this, 'message', { value: message, enumerable: true, writable: true, configurable: true });
    this.code = code;
    this.details = details;
    this.hint = hint;
  }

  toJSON() {
    return { message: this.message, code: this.code, details: this.details, hint: this.hint };
  }
}
