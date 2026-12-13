/**
 * Randomized sync simulator against the in-memory server.
 *
 * Reproducing a failure: fast-check prints `seed` and `path` when a history
 * fails. Run again with
 *   SYNC_SIM_SEED=<seed> SYNC_SIM_PATH=<path> npx vitest run test/sync/simulator.test.js
 * SYNC_SIM_RUNS raises (or lowers) the number of generated histories.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { createMemorySyncServer } from '../../sync/memoryServer.js';
import { historyArb, runHistory } from './simulator.js';

const SEED = Number(process.env.SYNC_SIM_SEED || 20261212);
const RUNS = Number(process.env.SYNC_SIM_RUNS || 1500);
const PATH = process.env.SYNC_SIM_PATH || undefined;
const USER = 'aaaaaaaa-0000-4000-8000-000000000001';

export async function simulateInMemory(history) {
  let tick = 0;
  const server = createMemorySyncServer({ now: () => new Date(Date.UTC(2026, 5, 1) + (tick += 1) * 1000).toISOString() });
  const report = await runHistory({
    server,
    userId: USER,
    ns: '5eed0001',
    history,
    truthNow: () => server._state.snapshot(USER),
  });

  // 3. exactly once: every acknowledged event took effect once, and only once.
  const user = server._state.users.get(USER);
  const count = (list, key) => list.reduce((map, item) => map.set(item[key], (map.get(item[key]) || 0) + 1), new Map());
  const reviewCounts = count(user.reviewLog, 'id');
  for (const opId of report.reviews) expect(reviewCounts.get(opId)).toBe(1);
  expect([...reviewCounts.values()].every((n) => n === 1)).toBe(true);
  const sessionCounts = count(server._state.effects.sessions, 'completionId');
  for (const id of report.sessions) expect(sessionCounts.get(id)).toBe(1);
  expect([...sessionCounts.values()].every((n) => n === 1)).toBe(true);
  const attemptCounts = count(server._state.effects.attempts, 'attemptId');
  for (const id of report.attempts) expect(attemptCounts.get(id)).toBe(1);
  expect([...attemptCounts.values()].every((n) => n === 1)).toBe(true);
  expect(user.attempts.size).toBe(attemptCounts.size);

  // 4. the stored rows, not only what a pull shows: one open conflict per item.
  const open = [...user.conflicts.values()].filter((row) => row.status === 'open');
  expect(new Set(open.map((row) => `${row.entity}:${row.entityId}`)).size).toBe(open.length);
  const historyIds = user.history.map((entry) => entry.id);
  expect(new Set(historyIds).size).toBe(historyIds.length);
  return { report, server };
}

describe('randomized multi-device histories (in-memory server)', () => {
  it(`holds every sync guarantee over ${RUNS} generated histories (seed ${SEED})`, async () => {
    const totals = { ops: 0, conflicts: 0, statuses: {} };
    await fc.assert(
      fc.asyncProperty(historyArb, async (history) => {
        const { report } = await simulateInMemory(history);
        totals.ops += report.opStatus.size;
        totals.conflicts += report.conflicts.length;
        for (const [status, n] of Object.entries(report.statuses)) totals.statuses[status] = (totals.statuses[status] || 0) + n;
      }),
      { seed: SEED, path: PATH, numRuns: RUNS },
    );
    // The generator must actually reach the interesting cases.
    if (!PATH && RUNS >= 500) {
      expect(totals.statuses.conflict).toBeGreaterThan(100);
      expect(totals.statuses.merged).toBeGreaterThan(10);
      expect(totals.statuses.applied).toBeGreaterThan(1000);
    }
    // The one line a run prints: how much ground the generator covered (visible with --reporter=verbose).
    // eslint-disable-next-line no-console
    console.log(`[sync simulator] ${RUNS} histories, seed ${SEED}: ${totals.ops} ops`, totals.statuses);
  }, 600_000);
});
