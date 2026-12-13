import { isTransientDbError } from '../db/index.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * An expected failure in the flashcard / quiz / XP code: it carries the HTTP
 * status and the stable `code` the response (or a sync result) should have.
 * A 4xx status means "retrying the same request cannot succeed".
 */
export class StudyError extends Error {
  constructor(status, code, message, extra = undefined, options = undefined) {
    super(message, options);
    this.name = 'StudyError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const UNREADABLE_HINT = 'It may be a scan or an image without readable text, or it may still be processing. '
  + 'Try again in a moment, or upload a version that contains text.';

/** The 422 returned when a selected file has no text to generate study material from. */
export function fileTextUnavailable(fileNames) {
  const names = [...new Set(fileNames.map((name) => String(name || 'this file')))];
  const quoted = names.map((name) => `"${name}"`);
  const list = quoted.length <= 2
    ? quoted.join(' and ')
    : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
  return new StudyError(422, 'FILE_TEXT_UNAVAILABLE', `We couldn't read any text from ${list}. ${UNREADABLE_HINT}`, { files: names });
}

/** True for a thrown error or a table-helper `error` that means the database could not be reached. */
export function isUnavailable(error) {
  return Boolean(error) && (error.code === 'SERVICE_UNAVAILABLE' || isTransientDbError(error));
}

/**
 * Send the response for a failed study request.
 * `legacySuccessFlag` adds `success: false` for the endpoints whose clients still read it.
 */
export function sendStudyError(res, error, { status = 500, message = 'Internal server error', code, legacySuccessFlag = false } = {}) {
  const flag = legacySuccessFlag ? { success: false } : {};
  if (error instanceof StudyError) {
    return res.status(error.status).json({ ...flag, error: { message: error.message, code: error.code, ...(error.extra || {}) } });
  }
  if (isUnavailable(error)) {
    res.set('Retry-After', '5');
    return res.status(503).json({
      ...flag,
      error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true },
    });
  }
  if (isAiNotConfigured(error)) {
    // The server runs without an AI key: say so, rather than "failed to generate".
    return res.status(503).json({ ...flag, error: { message: error.message, code: 'AI_NOT_CONFIGURED' } });
  }
  return res.status(status).json({ ...flag, error: code ? { message, code } : { message } });
}

/** True for the error an AI call raises on a server that has no key for the provider (config/aiAvailability.js). */
export function isAiNotConfigured(error) {
  return Boolean(error) && error.code === 'AI_NOT_CONFIGURED';
}

/** First problem of a failed zod parse as a 400 StudyError (the full list is kept in `details`). */
export function validationError(zodError, code = 'VALIDATION_ERROR') {
  const issues = zodError.issues || zodError.errors || [];
  const details = issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }));
  return new StudyError(400, code, details[0]?.message || 'Invalid request', { details });
}
