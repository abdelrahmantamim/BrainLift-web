// AI provider keys are optional: the server starts and serves everything else
// without them, and the AI endpoints say clearly that they are not available.

/** Raised when an AI feature is used on a server that has no key for that provider. */
export class AiUnavailableError extends Error {
  constructor(provider) {
    super('AI features are not configured on this server.');
    this.name = 'AiUnavailableError';
    this.code = 'AI_NOT_CONFIGURED';
    this.status = 503;
    this.provider = provider;
  }
}

export function isAiConfigured() {
  return Boolean(process.env.OPENAI_API_KEY || process.env.GOOGLE_API_KEY);
}

/** Middleware for AI endpoints: a clear 503 instead of a provider stack trace. */
export function requireAiConfigured(req, res, next) {
  if (isAiConfigured()) return next();
  return res.status(503).json({
    error: { message: 'AI features are not configured on this server.', code: 'AI_NOT_CONFIGURED' }
  });
}
