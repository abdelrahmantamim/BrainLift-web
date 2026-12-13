import { describe, expect, it } from 'vitest';
import { RATING_QUALITY, dueQueue, isDueAt, isPassingQuality, nextDueTime, ratingFromQuality } from '../spacedRepetition';

const NOW = Date.UTC(2026, 0, 5, 9, 0, 0);
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe('study ratings on the 0–5 scale', () => {
  it('maps each button to a quality and back', () => {
    expect(RATING_QUALITY).toEqual({ again: 0, hard: 1, good: 3, easy: 5 });
    for (const [rating, quality] of Object.entries(RATING_QUALITY)) {
      expect(ratingFromQuality(quality)).toBe(rating);
    }
  });

  it('gives every quality a button, the way the sync engine reads it', () => {
    expect([0, 1, 2, 3, 4, 5].map(ratingFromQuality)).toEqual(['again', 'hard', 'hard', 'good', 'good', 'easy']);
  });

  it('counts 3 and above as a pass', () => {
    expect([0, 1, 2, 3, 4, 5].map(isPassingQuality)).toEqual([false, false, false, true, true, true]);
  });
});

describe('what is due', () => {
  it('treats a card never reviewed, or with an unreadable date, as due', () => {
    expect(isDueAt(null, NOW)).toBe(true);
    expect(isDueAt(undefined, NOW)).toBe(true);
    expect(isDueAt('not a date', NOW)).toBe(true);
  });

  it('is due at and after its time, not before', () => {
    expect(isDueAt(at(-1), NOW)).toBe(true);
    expect(isDueAt(at(0), NOW)).toBe(true);
    expect(isDueAt(at(1), NOW)).toBe(false);
  });

  it('orders the queue: never reviewed in deck order, then most overdue first', () => {
    const cards = [
      { id: 'soon', nextDue: at(5) },
      { id: 'b', nextDue: at(-10) },
      { id: 'new1', nextDue: null },
      { id: 'a', nextDue: at(-100) },
      { id: 'new2' },
    ];
    expect(dueQueue(cards, NOW).map((card) => card.id)).toEqual(['new1', 'new2', 'a', 'b']);
    expect(dueQueue([], NOW)).toEqual([]);
  });

  it('finds the earliest time a card that is not due becomes due', () => {
    expect(nextDueTime([{ nextDue: at(50) }, { nextDue: at(20) }, { nextDue: at(-20) }, { nextDue: null }], NOW)).toBe(NOW + 20 * 60_000);
    expect(nextDueTime([{ nextDue: null }, { nextDue: at(-1) }], NOW)).toBeNull();
  });
});
