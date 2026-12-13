import type { SpacedRepetitionResult } from '@/types/flashcard.types';

/**
 * SM-2 Spaced Repetition Algorithm
 * Based on the SuperMemo 2 algorithm for spaced repetition learning
 */
export function calculateSpacedRepetition(
  currentEaseFactor: number,
  currentInterval: number,
  currentRepetitions: number,
  rating: 'again' | 'hard' | 'good' | 'easy'
): SpacedRepetitionResult {
  // Convert rating to quality (0-3)
  const qualityMap = {
    again: 0,
    hard: 1,
    good: 2,
    easy: 3,
  };
  const quality = qualityMap[rating];

  let easeFactor = currentEaseFactor;
  let interval = currentInterval;
  let repetitions = currentRepetitions;

  // Calculate new ease factor
  easeFactor = Math.max(1.3, easeFactor + (0.1 - (3 - quality) * (0.08 + (3 - quality) * 0.02)));

  // Calculate interval based on quality
  if (quality < 2) {
    // Failed card - reset
    repetitions = 0;
    interval = 1;
  } else {
    // Passed card
    if (repetitions === 0) {
      interval = 1;
    } else if (repetitions === 1) {
      interval = 6;
    } else {
      interval = Math.round(interval * easeFactor);
    }
    repetitions += 1;
  }

  // Apply rating-specific adjustments
  switch (rating) {
    case 'easy':
      interval = Math.round(interval * 1.3);
      break;
    case 'hard':
      interval = Math.round(interval * 0.6);
      break;
  }

  // Calculate next due date
  const nextDue = new Date();
  nextDue.setDate(nextDue.getDate() + interval);

  return {
    easeFactor,
    interval,
    repetitions,
    nextDue: nextDue.toISOString(),
  };
}

/**
 * Check if a card is due for review
 */
export function isCardDue(nextDue?: string): boolean {
  if (!nextDue) return true;
  return new Date(nextDue) <= new Date();
}

/**
 * Get cards that are due for review
 */
export function getDueCards<T extends { nextDue?: string }>(cards: T[]): T[] {
  return cards.filter(card => isCardDue(card.nextDue));
}

/**
 * Sort cards by due date (most overdue first)
 */
export function sortByDueDate<T extends { nextDue?: string }>(cards: T[]): T[] {
  return [...cards].sort((a, b) => {
    if (!a.nextDue) return -1;
    if (!b.nextDue) return 1;
    return new Date(a.nextDue).getTime() - new Date(b.nextDue).getTime();
  });
}

// ───────────────────────── additions for the offline-first screens ─────────────────────────

export type StudyRating = 'again' | 'hard' | 'good' | 'easy';

/**
 * The four study buttons on the 0–5 quality scale that `sync.cards.review`
 * takes. Below 3 is a lapse (the card starts over), 3 and above is a pass.
 */
export const RATING_QUALITY = { again: 0, hard: 1, good: 3, easy: 5 } as const satisfies Record<StudyRating, number>;

/** Inverse of `RATING_QUALITY`, total over 0–5 so any stored quality maps to a button. */
export function ratingFromQuality(quality: number): StudyRating {
  if (quality >= 5) return 'easy';
  if (quality >= 3) return 'good';
  if (quality >= 1) return 'hard';
  return 'again';
}

/** A pass on the 0–5 scale (counts as a correct answer for the session summary). */
export function isPassingQuality(quality: number): boolean {
  return quality >= 3;
}

function dueTime(nextDue: string | null | undefined): number | null {
  if (!nextDue) return null;
  const time = new Date(nextDue).getTime();
  return Number.isNaN(time) ? null : time;
}

/** Like `isCardDue`, for the synced card shape (`nextDue` may be null) and an explicit clock. */
export function isDueAt(nextDue: string | null | undefined, now: number = Date.now()): boolean {
  const time = dueTime(nextDue);
  return time === null || time <= now;
}

/**
 * The cards to study now, in schedule order: cards never reviewed first (in
 * deck order), then the most overdue. Cards that are not due are left out.
 */
export function dueQueue<T extends { nextDue?: string | null }>(cards: readonly T[], now: number = Date.now()): T[] {
  return cards
    .map((card, index) => ({ card, index, time: dueTime(card.nextDue) }))
    .filter((entry) => entry.time === null || entry.time <= now)
    .sort((a, b) => {
      if (a.time === null || b.time === null) {
        if (a.time === b.time) return a.index - b.index;
        return a.time === null ? -1 : 1;
      }
      return a.time - b.time || a.index - b.index;
    })
    .map((entry) => entry.card);
}

/** When the next card becomes due, or null when nothing is scheduled in the future. */
export function nextDueTime<T extends { nextDue?: string | null }>(cards: readonly T[], now: number = Date.now()): number | null {
  let earliest: number | null = null;
  for (const card of cards) {
    const time = dueTime(card.nextDue);
    if (time !== null && time > now && (earliest === null || time < earliest)) earliest = time;
  }
  return earliest;
}
