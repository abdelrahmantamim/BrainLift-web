/**
 * HTTP side of "the database is temporarily unreachable".
 *
 * Contract (every endpoint): 503 +
 *   { error: { message, code: 'SERVICE_UNAVAILABLE', retryable: true } } + `Retry-After: 5`.
 * An outage must never look like 401/403/404 (clients would sign the user out
 * or drop data) and never like an empty 200 (an offline-first client would
 * take "no rows" as the truth).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isTransientDbError, UNAVAILABLE_MESSAGE } from './errors.js';

export const RETRY_AFTER_SECONDS = 5;

export const SERVICE_UNAVAILABLE_BODY = Object.freeze({
  error: Object.freeze({ message: UNAVAILABLE_MESSAGE, code: 'SERVICE_UNAVAILABLE', retryable: true }),
});

const requestStore = new AsyncLocalStorage();
let lastUnavailableAt = 0;

/** Called by the database layer whenever a statement fails because the database is unreachable. */
export function noteDbUnavailable() {
  lastUnavailableAt = Date.now();
  const store = requestStore.getStore();
  if (store) store.unavailable = true;
}

/**
 * True when the database was seen unreachable while this request was being
 * handled — its results must not be cached or presented as real data.
 */
export function requestSawDbOutage(req) {
  const store = (req && req.dbOutage) || requestStore.getStore();
  if (!store) return false;
  return store.unavailable || lastUnavailableAt >= store.startedAt;
}

/** True for DbUnavailableError and for the `error` of a table-helper result during an outage. */
export function isDbUnavailable(error) {
  return isTransientDbError(error);
}

/** Send the 503 envelope. Safe to call from any handler or middleware. */
export function sendDbUnavailable(res) {
  if (res.headersSent) return res;
  res.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return res.status(503).json(SERVICE_UNAVAILABLE_BODY);
}

/**
 * `if (respondIfDbUnavailable(error, res)) return;` — for handlers that catch
 * their own errors or inspect `{ error }` results.
 */
export function respondIfDbUnavailable(error, res) {
  if (!isDbUnavailable(error)) return false;
  sendDbUnavailable(res);
  return true;
}

/**
 * Safety net for the hundreds of handlers that turn any failed lookup into
 * "not found" / "unauthorized" / a generic 500 / an empty list. Mounted once,
 * after the body parsers and before the routes.
 *
 * - If a statement issued while handling THIS request failed because the
 *   database was unreachable, whatever the handler then sends is replaced by
 *   the 503 envelope.
 * - Some middleware (multipart parsing) loses the per-request context. As a
 *   fallback, an error response (status >= 400) sent by a request during
 *   whose lifetime the database was seen unreachable is replaced as well.
 *
 * Streaming responses that already sent their headers are left alone.
 */
export function dbOutageGuard(req, res, next) {
  const store = { unavailable: false, startedAt: Date.now(), replaced: false };
  req.dbOutage = store;
  const originalSend = res.send;
  res.send = function guardedSend(body) {
    if (!store.replaced && !res.headersSent) {
      const sawOutage = store.unavailable || (res.statusCode >= 400 && lastUnavailableAt >= store.startedAt);
      if (sawOutage) {
        store.replaced = true;
        res.status(503);
        res.set('Retry-After', String(RETRY_AFTER_SECONDS));
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.removeHeader('ETag');
        return originalSend.call(this, JSON.stringify(SERVICE_UNAVAILABLE_BODY));
      }
    }
    return originalSend.call(this, body);
  };
  requestStore.run(store, next);
}
