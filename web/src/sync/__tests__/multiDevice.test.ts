import { describe, expect, it } from 'vitest';
import { coverage, runHistory, runSimulation, simulationSettings, type History } from './simulation';

const { seed, runs } = simulationSettings();
// Four slices with their own seeds, so a failure names a small slice to re-run.
const SLICES = 4;
const perSlice = Math.ceil(runs / SLICES);

describe(`multi-device simulation (seed ${seed}, ${perSlice * SLICES} histories)`, () => {
  it.each(Array.from({ length: SLICES }, (_, index) => index))(
    'slice %i: devices converge, nothing is lost, nothing is applied twice',
    async (index) => {
      // Slice 0 of a run started with this slice's seed is this slice again.
      await runSimulation(seed + index, perSlice, `SYNC_SIM_SEED=${seed + index} SYNC_SIM_RUNS=${perSlice * SLICES} npx vitest run src/sync/__tests__/multiDevice.test.ts -t "slice 0"`);
    },
    20 * 60_000,
  );

  it('the histories really exercised conflicts, retries, refusals and crashes', () => {
    console.info(`sync simulation: seed ${seed}, coverage ${JSON.stringify(coverage)}`);
    expect(coverage.histories).toBeGreaterThanOrEqual(runs);
    if (coverage.histories < 200) return; // a short debugging run proves nothing about coverage
    expect(coverage.ops / coverage.histories).toBeGreaterThan(5);
    for (const key of ['duplicates', 'conflicts', 'rejected', 'merged', 'resolved', 'openConflictsAtEnd', 'crashesMidPush', 'restoredCards', 'historyEntries'] as const) {
      expect(coverage[key], key).toBeGreaterThan(coverage.histories / 50);
    }
  });
});

describe('simulator scenarios', () => {
  const run = (history: History) => expect(runHistory(history)).resolves.toBeUndefined();

  it('a tab that crashes mid-push, after the server applied the ops, sends nothing twice', () =>
    run({
      devices: 2,
      actions: [
        { t: 'deck.create', d: 0, cards: 2 },
        { t: 'quiz.create', d: 0, questions: 2 },
        { t: 'crash', d: 0, when: 2 },
        { t: 'card.review', d: 0, pick: 0, quality: 4 },
        { t: 'quiz.attempt', d: 0, pick: 0, score: 80 },
        { t: 'session', d: 0, pick: 0 },
        { t: 'crash', d: 0, when: 2 },
        { t: 'sync', d: 1 },
        { t: 'card.update', d: 1, pick: 0, field: 1 },
        { t: 'crash', d: 1, when: 1 },
      ],
    }));

  it('three devices edit the same card while apart, then one resolves offline', () =>
    run({
      devices: 3,
      actions: [
        { t: 'deck.create', d: 0, cards: 1 },
        { t: 'sync', d: 0 },
        { t: 'sync', d: 1 },
        { t: 'sync', d: 2 },
        { t: 'card.update', d: 0, pick: 0, field: 0 },
        { t: 'card.update', d: 1, pick: 0, field: 0 },
        { t: 'card.update', d: 2, pick: 0, field: 0 },
        { t: 'sync', d: 0 },
        { t: 'sync', d: 1 },
        { t: 'sync', d: 2 },
        { t: 'sync', d: 1 },
        { t: 'offline', d: 1 },
        { t: 'resolve', d: 1, pick: 0, choice: 2 },
        { t: 'resolve', d: 0, pick: 0, choice: 0 },
      ],
    }));

  it('a deck deleted on one device while another adds, edits and reviews its cards', () =>
    run({
      devices: 2,
      actions: [
        { t: 'deck.create', d: 0, cards: 2 },
        { t: 'sync', d: 0 },
        { t: 'sync', d: 1 },
        { t: 'deck.remove', d: 0, pick: 0 },
        { t: 'card.create', d: 1, pick: 0, where: 1 },
        { t: 'card.update', d: 1, pick: 1, field: 1 },
        { t: 'card.review', d: 1, pick: 0, quality: 5 },
        { t: 'session', d: 1, pick: 0 },
        { t: 'lose', d: 0, fault: 1 },
        { t: 'sync', d: 1 },
      ],
    }));

  it('undo of a delete that another device has already seen', () =>
    run({
      devices: 2,
      actions: [
        { t: 'deck.create', d: 0, cards: 2 },
        { t: 'card.review', d: 0, pick: 0, quality: 5 },
        { t: 'sync', d: 0 },
        { t: 'sync', d: 1 },
        { t: 'card.remove', d: 0, pick: 0 },
        { t: 'sync', d: 0 },
        { t: 'sync', d: 1 },
        { t: 'card.restore', d: 0, pick: 0 },
        { t: 'card.update', d: 1, pick: 0, field: 0 },
      ],
    }));
});
