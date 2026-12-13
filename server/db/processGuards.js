/**
 * Process-level safety net.
 *
 * A database or network connection that drops can surface far away from any
 * request handler: a rejected promise nobody awaited (fire-and-forget
 * tracking writes), or an 'error' event on a socket with no listener. Node's
 * default for both is to kill the process, which turns a short database
 * outage into a full restart that signs nobody out but fails every in-flight
 * request. These handlers keep the process serving (and answering 503) until
 * the database is back.
 *
 * A synchronous exception that is NOT a connection problem still ends the
 * process, as before: after a genuine programming error the state of the
 * process is unknown and a clean restart is the safe option.
 */
import { isTransientDbError } from './errors.js';

const CONNECTION_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);

/** True for errors that mean "a connection went away" (database or any other socket). */
export function isConnectionError(error) {
  if (!error) return false;
  if (isTransientDbError(error)) return true;
  if (error.code && CONNECTION_CODES.has(String(error.code))) return true;
  if (error.cause && error.cause !== error) return isConnectionError(error.cause);
  return false;
}

let installed = null;

/**
 * @param {object} [options]
 * @param {{ error: Function }} [options.logger]  receives (scope, message, detail)
 * @param {(error: unknown) => void} [options.onFatal]  called for an uncaught non-connection exception;
 *        defaults to exiting with code 1
 * @param {NodeJS.Process} [options.target]  the emitter to attach to (tests pass their own)
 * @returns {() => void} uninstall
 */
export function installProcessGuards({ logger, onFatal, target = process } = {}) {
  if (installed && target === process) return installed;
  const log = (message, detail) => {
    if (logger && typeof logger.error === 'function') logger.error('Process', message, detail);
    else console.error(`[Process] ${message}`, detail ?? '');
  };
  const describe = (error) => (error && error.stack) || (error && error.message) || String(error);

  const onUnhandledRejection = (reason) => {
    if (isConnectionError(reason)) {
      log('A background task lost its connection (the process keeps running):', reason?.message || String(reason));
      return;
    }
    // Nothing synchronous was interrupted, so the process state is intact: log loudly, keep serving.
    log('Unhandled promise rejection (the process keeps running):', describe(reason));
  };

  const onUncaughtException = (error) => {
    if (isConnectionError(error)) {
      log('A connection failed outside any request (the process keeps running):', error?.message || String(error));
      return;
    }
    log('Uncaught exception, shutting down:', describe(error));
    if (onFatal) onFatal(error);
    else process.exit(1);
  };

  target.on('unhandledRejection', onUnhandledRejection);
  target.on('uncaughtException', onUncaughtException);
  const uninstall = () => {
    target.off('unhandledRejection', onUnhandledRejection);
    target.off('uncaughtException', onUncaughtException);
    if (target === process) installed = null;
  };
  if (target === process) installed = uninstall;
  return uninstall;
}
