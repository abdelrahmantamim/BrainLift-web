/**
 * A sign-in with Google/Apple that must be refused: a bad or forged token, a
 * state mismatch, an unverified address, a spent sign-in code.
 * `code` is a stable machine-readable reason; `status` the HTTP status for
 * JSON endpoints.
 */
export class OAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'OAuthError';
    this.code = code;
    this.status = status;
  }
}

/**
 * The identity provider (its key set or token endpoint) could not be reached
 * in time. Nothing was verified, so nothing is accepted: the caller answers
 * 503 "try again" exactly as for a database outage.
 */
export class OAuthUnavailableError extends Error {
  constructor(message = 'The sign-in provider could not be reached. Please try again.', options) {
    super(message, options);
    this.name = 'OAuthUnavailableError';
    this.code = 'SERVICE_UNAVAILABLE';
    this.status = 503;
    this.retryable = true;
  }
}
