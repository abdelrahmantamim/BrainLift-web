/**
 * Pure state of one flashcard study session. The whole object is kept in the
 * draft `flashcard-study:<deckId>`, so leaving the page, a reload or a crash
 * returns to the same card on the same side.
 */
import type { ReviewQuality } from '@/sync/contract';
import { dueQueue, isPassingQuality, nextDueTime, ratingFromQuality, type StudyRating } from '@/utils/spacedRepetition';

export interface StudyRatingEntry {
  cardId: string;
  quality: ReviewQuality;
}

export interface StudyDraft {
  v: 1;
  phase: 'idle' | 'studying' | 'complete';
  /** Identifies one run; guards the completion record against double firing. */
  sessionId: string;
  /** Practice runs go through every card and never touch the schedule. */
  practice: boolean;
  /** Card ids, in the order they are shown. */
  queue: string[];
  index: number;
  side: 'front' | 'back';
  ratings: StudyRatingEntry[];
  startTime: string | null;
  endTime: string | null;
}

export const IDLE_STUDY: StudyDraft = {
  v: 1,
  phase: 'idle',
  sessionId: '',
  practice: false,
  queue: [],
  index: 0,
  side: 'front',
  ratings: [],
  startTime: null,
  endTime: null,
};

export const studyDraftKey = (deckId: string): string => `flashcard-study:${deckId}`;

export function isStudyDraft(value: unknown): value is StudyDraft {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as StudyDraft;
  return (
    draft.v === 1 &&
    (draft.phase === 'idle' || draft.phase === 'studying' || draft.phase === 'complete') &&
    Array.isArray(draft.queue) &&
    Array.isArray(draft.ratings) &&
    typeof draft.index === 'number' &&
    (draft.side === 'front' || draft.side === 'back')
  );
}

interface Schedulable {
  id: string;
  question: string;
  answer: string;
  nextDue: string | null;
}

/** A row with neither a question nor an answer cannot be studied. */
const studiable = <T extends Schedulable>(cards: readonly T[]): T[] =>
  cards.filter((card) => card.question.trim() !== '' || card.answer.trim() !== '');

/** Cards that are due now, in schedule order. */
export function dueCards<T extends Schedulable>(cards: readonly T[], now: number): T[] {
  return dueQueue(studiable(cards), now);
}

export function countStudiable<T extends Schedulable>(cards: readonly T[]): number {
  return studiable(cards).length;
}

export function nextDueAfter<T extends Schedulable>(cards: readonly T[], now: number): number | null {
  return nextDueTime(studiable(cards), now);
}

export function startStudy<T extends Schedulable>(
  cards: readonly T[],
  options: { practice: boolean; now: number; sessionId: string },
): StudyDraft {
  const selected = options.practice ? studiable(cards) : dueCards(cards, options.now);
  if (selected.length === 0) return IDLE_STUDY;
  return {
    v: 1,
    phase: 'studying',
    sessionId: options.sessionId,
    practice: options.practice,
    queue: selected.map((card) => card.id),
    index: 0,
    side: 'front',
    ratings: [],
    startTime: new Date(options.now).toISOString(),
    endTime: null,
  };
}

export function flipStudy(draft: StudyDraft): StudyDraft {
  if (draft.phase !== 'studying') return draft;
  return { ...draft, side: draft.side === 'front' ? 'back' : 'front' };
}

function advance(draft: StudyDraft, now: number): StudyDraft {
  const index = draft.index + 1;
  if (index >= draft.queue.length) {
    return { ...draft, phase: 'complete', index: draft.queue.length, side: 'front', endTime: new Date(now).toISOString() };
  }
  return { ...draft, index, side: 'front' };
}

/**
 * Records the rating of the card currently shown and moves on. A rating for
 * any other card is ignored, which makes a double click harmless.
 */
export function rateStudy(draft: StudyDraft, cardId: string, quality: ReviewQuality, now: number): StudyDraft {
  if (draft.phase !== 'studying' || draft.queue[draft.index] !== cardId) return draft;
  return advance({ ...draft, ratings: [...draft.ratings, { cardId, quality }] }, now);
}

/**
 * Steps over cards that no longer exist (deleted here or on another device
 * since the session started).
 */
export function skipMissingCards(draft: StudyDraft, exists: (cardId: string) => boolean, now: number): StudyDraft {
  let current = draft;
  while (current.phase === 'studying' && !exists(current.queue[current.index])) {
    current = advance(current, now);
  }
  return current;
}

/**
 * A review is saved to the device a moment before the session's own record
 * of it. If the tab dies in between, the card comes back as "not rated yet"
 * although its review exists. Such a card — reviewed after this session
 * began, and still the one being shown — is taken as rated instead of being
 * asked (and scheduled) a second time. The button is not known any more, only
 * whether it was a pass: a lapse leaves the card with no repetitions.
 */
export function adoptRecordedReviews(
  draft: StudyDraft,
  cardOf: (cardId: string) => { lastReviewed: string | null; repetitions: number } | undefined,
  now: number,
): StudyDraft {
  if (draft.practice || !draft.startTime) return draft;
  const started = new Date(draft.startTime).getTime();
  let current = draft;
  while (current.phase === 'studying') {
    const cardId = current.queue[current.index];
    const card = cardOf(cardId);
    const reviewed = card?.lastReviewed ? new Date(card.lastReviewed).getTime() : NaN;
    if (!card || !(reviewed > started)) break;
    current = rateStudy(current, cardId, card.repetitions > 0 ? 3 : 0, now);
  }
  return current;
}

export interface StudySummary {
  reviewed: number;
  correct: number;
  counts: Record<StudyRating, number>;
  seconds: number;
}

export function summarizeStudy(draft: StudyDraft): StudySummary {
  const counts: Record<StudyRating, number> = { again: 0, hard: 0, good: 0, easy: 0 };
  let correct = 0;
  for (const rating of draft.ratings) {
    counts[ratingFromQuality(rating.quality)] += 1;
    if (isPassingQuality(rating.quality)) correct += 1;
  }
  const start = draft.startTime ? new Date(draft.startTime).getTime() : NaN;
  const end = draft.endTime ? new Date(draft.endTime).getTime() : NaN;
  const seconds = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 1000)) : 0;
  return { reviewed: draft.ratings.length, correct, counts, seconds };
}
