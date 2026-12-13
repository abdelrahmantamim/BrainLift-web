/**
 * The randomized sync simulator against the PostgreSQL store.
 *
 * Every generated history is played twice — once on the in-memory server and
 * once on the real service over PostgreSQL (migration 0003, triggers and all)
 * — and the two must end in the same place: same items in the same version
 * order, same tombstones, same open conflicts, same history, and the same
 * result for every operation. The simulator's own guarantees (convergence,
 * nothing lost, exactly once, one conflict per item, versions only grow) are
 * checked on both runs.
 *
 *   SYNC_SIM_PG_RUNS   histories to generate (default 120)
 *   SYNC_SIM_SEED / SYNC_SIM_PATH   as in test/sync/simulator.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { closePool, configureDatabase } from '../../db/index.js';
import { createTestDatabase } from '../helpers/pg.js';
import { createTestUser } from '../helpers/auth.js';
import { createSyncService } from '../../sync/engine.js';
import { createPgStore } from '../../sync/pgStore.js';
import { createMemorySyncServer } from '../../sync/memoryServer.js';
import { deriveId } from '../../sync/mergeCore.js';
import { comparable, historyArb, runHistory } from '../sync/simulator.js';

const SEED = Number(process.env.SYNC_SIM_SEED || 20261212);
const RUNS = Number(process.env.SYNC_SIM_PG_RUNS || 120);
const PATH = process.env.SYNC_SIM_PATH || undefined;

let db;

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
});

afterAll(async () => {
  await closePool();
  await db?.drop();
});

/** Requests reach both servers one at a time, so "at the same moment" means the same order on both. */
function oneAtATime(server) {
  let queue = Promise.resolve();
  const next = (fn) => {
    const run = queue.then(fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    push: (userId, body) => next(() => server.push(userId, body)),
    pull: (userId, query) => next(() => server.pull(userId, query)),
    history: (userId, query) => next(() => server.history(userId, query)),
    restore: (userId, id) => next(() => server.restore(userId, id)),
  };
}

const clock = () => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 5, 1) + (tick += 1) * 1000).toISOString();
};
const ids = (ns) => {
  let n = 0;
  return () => deriveId(ns, 'restored', String(n += 1));
};

function postgresServer(ns) {
  const sessions = new Map();
  const effects = {
    async completeFlashcardSession({ completionId }) {
      const duplicate = sessions.has(completionId);
      sessions.set(completionId, (sessions.get(completionId) || 0) + 1);
      return { duplicate };
    },
    // What the real service does to the tables sync reads, without the XP bookkeeping.
    async recordQuizAttempt({ userId, attemptId, quizId, score, totalQuestions, endTime }) {
      const { rowCount } = await db.pool.query(
        `INSERT INTO quiz_attempts (id, quiz_id, user_id, score, total_questions, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
        [attemptId, quizId, userId, score, totalQuestions, endTime],
      );
      return { duplicate: rowCount === 0, attemptId };
    },
  };
  const service = createSyncService({ store: createPgStore(), effects, now: clock(), newId: ids(ns) });
  return { service, sessions };
}

const sorted = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const outcome = (report) => ({
  items: comparable([...report.truth.entries()]),
  versions: [...report.truth.entries()].map(([key, item]) => [key, item.version]),
  tombstones: comparable(report.tombstones),
  tombstoneVersions: report.tombstones.map((change) => [change.id, change.version]),
  conflicts: comparable(report.conflicts),
  history: comparable(sorted(report.history)),
  results: [...report.opStatus.entries()],
});

describe('randomized multi-device histories (PostgreSQL store)', () => {
  it(`ends exactly where the in-memory server ends, over ${RUNS} generated histories (seed ${SEED})`, async () => {
    let run = 0;
    const totals = { ops: 0, statuses: {} };
    await fc.assert(
      fc.asyncProperty(historyArb, async (history) => {
        run += 1;
        const ns = (0x51000000 + run).toString(16);
        const user = await createTestUser(db.pool);

        const memory = createMemorySyncServer({ now: clock(), newId: ids(ns) });
        const expected = await runHistory({ server: oneAtATime(memory), userId: user.id, ns, history });

        const { service, sessions } = postgresServer(ns);
        const actual = await runHistory({ server: oneAtATime(service), userId: user.id, ns, history });

        expect(outcome(actual)).toEqual(outcome(expected));

        // The tables themselves, not only what the API shows.
        const one = async (text) => (await db.pool.query(text, [user.id])).rows[0];
        const state = memory._state.users.get(user.id);
        const live = await one(
          `SELECT (SELECT count(*) FROM flashcard_decks WHERE user_id = $1)
                + (SELECT count(*) FROM flashcards WHERE user_id = $1)
                + (SELECT count(*) FROM quizzes WHERE user_id = $1) AS n`,
        );
        expect(Number(live.n)).toBe(actual.truth.size);
        // exactly once
        const reviews = await one('SELECT count(*) AS n FROM flashcard_review_log WHERE user_id = $1');
        expect(Number(reviews.n)).toBe(state.reviewLog.length);
        for (const opId of actual.reviews) {
          const { rows } = await db.pool.query('SELECT 1 FROM flashcard_review_log WHERE user_id = $1 AND id = $2', [user.id, opId]);
          expect(rows).toHaveLength(1);
        }
        const attempts = await one(
          `SELECT (SELECT count(*) FROM quiz_attempts WHERE user_id = $1)
                + (SELECT COALESCE(sum(jsonb_array_length(children)), 0) FROM sync_trash WHERE user_id = $1 AND entity = 'quiz') AS n`,
        );
        expect(Number(attempts.n)).toBe(state.attempts.size);
        expect([...sessions.keys()].sort()).toEqual(memory._state.effects.sessions.map((s) => s.completionId).sort());
        const ops = await one('SELECT count(*) AS n FROM sync_ops WHERE user_id = $1');
        expect(Number(ops.n)).toBe(state.ops.size);
        // a card never outlives its deck, and always belongs to its deck's owner
        const stray = await one(
          `SELECT count(*) AS n FROM flashcards f LEFT JOIN flashcard_decks d ON d.id = f.deck_id
           WHERE f.user_id = $1 AND (d.id IS NULL OR d.user_id <> f.user_id OR f.position IS NULL OR f.sync_version IS NULL)`,
        );
        expect(Number(stray.n)).toBe(0);
        const counter = await one('SELECT seq FROM sync_counters WHERE user_id = $1');
        expect(Number(counter?.seq || 0)).toBe(state.seq);

        totals.ops += actual.opStatus.size;
        for (const [status, n] of Object.entries(actual.statuses)) totals.statuses[status] = (totals.statuses[status] || 0) + n;
      }),
      { seed: SEED, path: PATH, numRuns: RUNS },
    );
    // eslint-disable-next-line no-console
    console.log(`[sync simulator / PostgreSQL] ${RUNS} histories, seed ${SEED}: ${totals.ops} ops`, totals.statuses);
    if (!PATH && RUNS >= 100) expect(totals.statuses.conflict).toBeGreaterThan(5);
  }, 900_000);
});
