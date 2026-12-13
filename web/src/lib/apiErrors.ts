/** User-facing wording for failed requests, shared by the axios client and the auth service. */

export const NETWORK_ERROR_MESSAGE = "Couldn't reach BrainLift. Check your connection and try again.";
export const SERVICE_UNAVAILABLE_MESSAGE = 'BrainLift is having trouble right now. Please try again in a moment.';
export const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Please sign in again.';

/**
 * Seconds to wait from a `Retry-After` value (delta-seconds or an HTTP date).
 * Null when the value is missing or unusable.
 */
export function parseRetryAfterSeconds(value: unknown, now: number = Date.now()): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.round((date - now) / 1000));
}

/** "Too many attempts. Try again in N minutes." */
export function rateLimitMessage(retryAfterSeconds: number | null): string {
  if (retryAfterSeconds === null) return 'Too many attempts. Try again in a few minutes.';
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

/** The sentence shown when the server sent a status but no message of its own. */
export function fallbackMessageForStatus(status: number): string {
  if (status === 401) return 'Please sign in to continue.';
  if (status === 403) return "You don't have access to that.";
  if (status === 404) return "We couldn't find what you were looking for.";
  if (status === 408 || status === 504) return 'That took too long. Please try again.';
  if (status === 413) return "That's too large to send. Try something smaller.";
  if (status === 429) return rateLimitMessage(null);
  if (status >= 500) return SERVICE_UNAVAILABLE_MESSAGE;
  return "That request wasn't accepted. Check what you entered and try again.";
}

interface ErrorBody {
  message?: unknown;
  error?: { message?: unknown; retryAfter?: unknown } | string;
  retryAfter?: unknown;
}

/** The server's own message from an app error envelope, if it sent one. */
export function serverMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as ErrorBody;
  if (typeof data.error === 'object' && data.error && typeof data.error.message === 'string' && data.error.message) {
    return data.error.message;
  }
  if (typeof data.message === 'string' && data.message) return data.message;
  if (typeof data.error === 'string' && data.error) return data.error;
  return null;
}

type HeaderSource = { get?: (name: string) => unknown } | Record<string, unknown> | null | undefined;

function readHeader(headers: HeaderSource, name: string): unknown {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get: (n: string) => unknown }).get(name) ?? undefined;
  }
  const record = headers as Record<string, unknown>;
  return record[name] ?? record[name.toLowerCase()];
}

/**
 * How long a 429 asks the client to wait: the `Retry-After` header, else the
 * rate limiter's `RateLimit-Reset` header, else a `retryAfter` field in the body.
 */
export function retryAfterFromResponse(headers: HeaderSource, body?: unknown, now: number = Date.now()): number | null {
  const fromHeader =
    parseRetryAfterSeconds(readHeader(headers, 'Retry-After'), now) ??
    parseRetryAfterSeconds(readHeader(headers, 'RateLimit-Reset'), now);
  if (fromHeader !== null) return fromHeader;
  if (body && typeof body === 'object') {
    const data = body as ErrorBody;
    const nested = typeof data.error === 'object' && data.error ? data.error.retryAfter : undefined;
    return parseRetryAfterSeconds(nested ?? data.retryAfter, now);
  }
  return null;
}

/** The sentence to show for a failed HTTP response. */
export function messageForResponse(status: number, body: unknown, headers?: HeaderSource): string {
  if (status === 429) {
    const wait = retryAfterFromResponse(headers, body);
    if (wait !== null) return rateLimitMessage(wait);
    return serverMessage(body) ?? rateLimitMessage(null);
  }
  if (status === 503) return SERVICE_UNAVAILABLE_MESSAGE;
  return serverMessage(body) ?? fallbackMessageForStatus(status);
}

/**
 * A specific sentence for any thrown request error (axios or the auth
 * service's). Use it for a screen's own inline error or toast.
 */
export function describeApiError(error: unknown): string {
  const candidate = error as {
    response?: { status?: number; data?: unknown; headers?: HeaderSource };
    request?: unknown;
    userMessage?: unknown;
    isAxiosError?: boolean;
  } | null;
  if (candidate && typeof candidate.userMessage === 'string') return candidate.userMessage;
  if (candidate?.response && typeof candidate.response.status === 'number') {
    return messageForResponse(candidate.response.status, candidate.response.data, candidate.response.headers);
  }
  if (candidate?.isAxiosError || candidate?.request) return NETWORK_ERROR_MESSAGE;
  if (error instanceof TypeError) return NETWORK_ERROR_MESSAGE;
  if (error instanceof Error && error.message) return error.message;
  return NETWORK_ERROR_MESSAGE;
}
