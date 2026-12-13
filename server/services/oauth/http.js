/**
 * Outbound HTTP for the OAuth flows: every request is bounded in time and in
 * response size, and any failure to get a usable answer is an
 * OAuthUnavailableError (retryable), never a silent fallback.
 */
import { OAuthUnavailableError } from './errors.js';

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

let fetchImpl = (...args) => globalThis.fetch(...args);

/** Replace the HTTP client (tests use this so nothing touches the network). Pass nothing to restore. */
export function setOAuthFetch(fn) {
  fetchImpl = fn ?? ((...args) => globalThis.fetch(...args));
}

export function oauthTimeoutMs() {
  const configured = Number(process.env.OAUTH_HTTP_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}

/**
 * Fetch and parse JSON.
 * @returns {Promise<{ status: number, ok: boolean, body: any }>}
 * @throws {OAuthUnavailableError} on network failure, timeout, 5xx, or an unreadable body
 */
export async function fetchJson(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), oauthTimeoutMs());
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
    if (response.status >= 500) {
      throw new OAuthUnavailableError(undefined, { cause: new Error(`${new URL(url).host} answered ${response.status}`) });
    }
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new OAuthUnavailableError(undefined, { cause: new Error('response too large') });
    }
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (error) {
      throw new OAuthUnavailableError(undefined, { cause: error });
    }
    return { status: response.status, ok: response.status >= 200 && response.status < 300, body };
  } catch (error) {
    if (error instanceof OAuthUnavailableError) throw error;
    throw new OAuthUnavailableError(undefined, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
