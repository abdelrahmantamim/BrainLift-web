/**
 * A stand-in for `server/db/index.js` in unit tests.
 *
 * A test says what a statement answers by matching on its SQL text:
 *
 *   vi.mock('../db/index.js', async () => (await import('./helpers/fakeSql.js')).dbModule);
 *   on(/FROM quizzes/, ([quizId, userId]) => ({ rows: [...] }));
 *
 * The most recently registered matching handler wins; an unmatched statement
 * answers with no rows. Every statement is kept in `sql.calls`.
 */
export const sql = { calls: [], handlers: [] };

export function on(pattern, handler) {
  sql.handlers.unshift([pattern, handler]);
}

export function resetSql() {
  sql.calls.length = 0;
  sql.handlers.length = 0;
}

export const callsTo = (pattern) => sql.calls.filter((call) => pattern.test(call.text));

export async function runSql(text, params) {
  sql.calls.push({ text, params });
  for (const [pattern, handler] of sql.handlers) {
    if (pattern.test(text)) {
      const result = await handler(params, text);
      return { rowCount: result?.rows?.length ?? 0, ...result };
    }
  }
  return { rows: [], rowCount: 0 };
}

/** What the real module throws when PostgreSQL cannot be reached. */
export class FakeUnavailable extends Error {
  constructor() {
    super('The service is temporarily unavailable. Please try again.');
    this.code = 'SERVICE_UNAVAILABLE';
    this.retryable = true;
  }
}

export const dbModule = {
  query: (text, params) => runSql(text, params),
  withTransaction: (fn) => fn({ query: (text, params) => runSql(text, params) }),
  isTransientDbError: (error) => error instanceof FakeUnavailable,
  DbUnavailableError: FakeUnavailable,
};
