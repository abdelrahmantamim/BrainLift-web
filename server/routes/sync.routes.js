/**
 * Offline sync API (docs/OFFLINE_SYNC.md §4), mounted at /api/sync.
 *
 *   POST /push                  { deviceId, deviceLabel?, ops[≤100] } → { results }
 *   GET  /pull?cursor&limit     → { changes, conflicts, cursor, hasMore }
 *   GET  /history?section=…     or ?entity=…&entityId=… → { entries }
 *   POST /history/:id/restore   → { records }
 *
 * The router checks the shape of a request; what an operation means is
 * decided by `sync/mergeCore.js`. A push never fails because one operation is
 * bad: that operation's result says `rejected` and the rest are applied.
 */
import express from 'express';
import { z } from 'zod';
import logger from '../utils/serverLogger.js';
import { isDbUnavailable, sendDbUnavailable } from '../db/http.js';
import { createUserLimiter } from '../middleware/rateLimiter.middleware.js';
import { createServerSyncService, SyncError, MAX_OPS_PER_PUSH, MAX_PULL_LIMIT } from '../sync/index.js';

// A device syncs after every change and on a timer, and empties a long offline
// queue in bursts of 100 operations, so the allowance is far above the one for
// AI generation. Counted per account.
const syncLimiter = createUserLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.SYNC_RATE_LIMIT_MAX) || 1200,
  message: 'Too many sync requests, please try again later.',
});

const pushSchema = z.object({
  deviceId: z.string().min(1).max(200),
  deviceLabel: z.string().max(200).nullish(),
  // Each operation is validated on its own, so one bad operation cannot sink the batch.
  ops: z.array(z.unknown()).max(MAX_OPS_PER_PUSH),
});

const pullSchema = z.object({
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).default(MAX_PULL_LIMIT),
});

const historySchema = z.union([
  z.object({ section: z.enum(['flashcards', 'quizzes']) }),
  z.object({ entity: z.enum(['deck', 'card', 'quiz']), entityId: z.string().uuid() }),
]);

function invalid(res, error, code = 'VALIDATION') {
  const issue = (error.issues || [])[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return res.status(400).json({ error: { message: issue ? `${where}${issue.message}` : 'Invalid request', code } });
}

function fail(res, error, what) {
  if (error instanceof SyncError) {
    return res.status(error.status).json({ error: { message: error.message, code: error.code } });
  }
  // An outage — of the database, or of a service an operation needed — is
  // always "try again", never an answer a device could mistake for the truth.
  if (isDbUnavailable(error) || error?.status === 503) return sendDbUnavailable(res);
  logger.error('Sync', `${what} failed:`, error);
  return res.status(500).json({ error: { message: 'Sync failed. Please try again.', code: 'SYNC_FAILED' } });
}

/** @param {{ service?: ReturnType<typeof createServerSyncService> }} [options]  the service is injectable for tests */
export function createSyncRouter({ service = createServerSyncService() } = {}) {
  const router = express.Router();
  router.use(syncLimiter);

  router.post('/push', async (req, res) => {
    // Study text is stored exactly as typed ("a < b", "<div>"), so the body is
    // read as it arrived, before the global HTML-stripping sanitizer (see the
    // /api/sync lines in server.js). Nothing here is ever rendered as HTML.
    const received = req.syncBody ?? req.body;
    const body = received && typeof received === 'object' ? received : {};
    if (Array.isArray(body.ops) && body.ops.length > MAX_OPS_PER_PUSH) {
      return res.status(400).json({
        error: { message: `At most ${MAX_OPS_PER_PUSH} operations per push`, code: 'TOO_MANY_OPS' },
      });
    }
    const parsed = pushSchema.safeParse(body);
    if (!parsed.success) return invalid(res, parsed.error);
    try {
      return res.json(await service.push(req.userId, parsed.data));
    } catch (error) {
      return fail(res, error, 'Push');
    }
  });

  router.get('/pull', async (req, res) => {
    const parsed = pullSchema.safeParse(req.query);
    if (!parsed.success) return invalid(res, parsed.error);
    try {
      return res.json(await service.pull(req.userId, parsed.data));
    } catch (error) {
      return fail(res, error, 'Pull');
    }
  });

  router.get('/history', async (req, res) => {
    const { section, entity, entityId } = req.query;
    const parsed = historySchema.safeParse(section !== undefined ? { section } : { entity, entityId });
    if (!parsed.success) {
      return res.status(400).json({
        error: { message: 'Give either section (flashcards or quizzes), or entity and entityId', code: 'VALIDATION' },
      });
    }
    try {
      return res.json(await service.history(req.userId, parsed.data));
    } catch (error) {
      return fail(res, error, 'History');
    }
  });

  router.post('/history/:id/restore', async (req, res) => {
    try {
      return res.json(await service.restore(req.userId, req.params.id));
    } catch (error) {
      return fail(res, error, 'Restore');
    }
  });

  return router;
}

export default createSyncRouter;
