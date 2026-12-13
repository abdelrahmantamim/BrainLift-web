import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  IDLE_STUDY,
  adoptRecordedReviews,
  countStudiable,
  dueCards,
  flipStudy,
  isStudyDraft,
  nextDueAfter,
  rateStudy,
  skipMissingCards,
  startStudy,
  studyDraftKey,
  summarizeStudy,
} from '../studySession';

const NOW = Date.UTC(2026, 0, 5, 9, 0, 0);
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const card = (id: string, nextDue: string | null = null, question = `q-${id}`, answer = `a-${id}`) => ({ id, question, answer, nextDue });

describe('study queue', () => {
  it('has one draft per deck', () => {
    expect(studyDraftKey('d1')).toBe('flashcard-study:d1');
  });

  it('takes the due cards in schedule order: never reviewed first, then the most overdue', () => {
    const cards = [card('later', at(60)), card('overdue-1h', at(-60)), card('new-1'), card('overdue-2d', at(-2880)), card('new-2'), card('now', at(0))];
    expect(dueCards(cards, NOW).map((c) => c.id)).toEqual(['new-1', 'new-2', 'overdue-2d', 'overdue-1h', 'now']);
  });

  it('leaves out rows with neither a question nor an answer', () => {
    const cards = [card('blank', null, ' ', ''), card('half', null, 'q', ''), card('full')];
    expect(dueCards(cards, NOW).map((c) => c.id)).toEqual(['half', 'full']);
    expect(countStudiable(cards)).toBe(2);
  });

  it('knows when the next card is due', () => {
    expect(nextDueAfter([card('a', at(90)), card('b', at(30)), card('c', at(-5))], NOW)).toBe(NOW + 30 * 60_000);
    expect(nextDueAfter([card('a', at(-5)), card('b')], NOW)).toBeNull();
    expect(nextDueAfter([], NOW)).toBeNull();
  });
});

describe('a study session', () => {
  const cards = [card('a'), card('b', at(-10)), card('c', at(60))];

  it('starts on the first due card, front side up', () => {
    const session = startStudy(cards, { practice: false, now: NOW, sessionId: 's1' });
    expect(session).toMatchObject({ phase: 'studying', sessionId: 's1', practice: false, queue: ['a', 'b'], index: 0, side: 'front', ratings: [] });
    expect(session.startTime).toBe(new Date(NOW).toISOString());
  });

  it('stays idle when nothing is due, and practice takes every card', () => {
    expect(startStudy([card('c', at(60))], { practice: false, now: NOW, sessionId: 's' })).toBe(IDLE_STUDY);
    expect(startStudy(cards, { practice: true, now: NOW, sessionId: 's' }).queue).toEqual(['a', 'b', 'c']);
    expect(startStudy([], { practice: true, now: NOW, sessionId: 's' })).toBe(IDLE_STUDY);
  });

  it('flips, rates, moves to the next card front side up, and completes', () => {
    let session = startStudy(cards, { practice: false, now: NOW, sessionId: 's1' });
    session = flipStudy(session);
    expect(session.side).toBe('back');
    session = rateStudy(session, 'a', 5, NOW + 4000);
    expect(session).toMatchObject({ phase: 'studying', index: 1, side: 'front', ratings: [{ cardId: 'a', quality: 5 }] });
    session = rateStudy(flipStudy(session), 'b', 0, NOW + 9000);
    expect(session).toMatchObject({ phase: 'complete', index: 2, side: 'front' });
    expect(session.endTime).toBe(new Date(NOW + 9000).toISOString());
    expect(summarizeStudy(session)).toEqual({ reviewed: 2, correct: 1, counts: { again: 1, hard: 0, good: 0, easy: 1 }, seconds: 9 });
  });

  it('ignores a rating for a card that is not the one shown (double click)', () => {
    const session = startStudy(cards, { practice: false, now: NOW, sessionId: 's1' });
    const once = rateStudy(session, 'a', 3, NOW);
    expect(rateStudy(once, 'a', 3, NOW)).toBe(once);
    expect(rateStudy(IDLE_STUDY, 'a', 3, NOW)).toBe(IDLE_STUDY);
    expect(flipStudy(IDLE_STUDY)).toBe(IDLE_STUDY);
  });

  it('steps over cards that were deleted since the session began', () => {
    const session = startStudy(cards, { practice: true, now: NOW, sessionId: 's1' });
    expect(skipMissingCards(session, (id) => id !== 'a' && id !== 'b', NOW)).toMatchObject({ phase: 'studying', index: 2 });
    expect(skipMissingCards(session, () => true, NOW)).toBe(session);
    const allGone = skipMissingCards(session, () => false, NOW + 1000);
    expect(allGone).toMatchObject({ phase: 'complete', ratings: [] });
  });

  it('takes a card as rated when its review was saved after the session began but the session never heard of it', () => {
    const session = startStudy(cards, { practice: false, now: NOW, sessionId: 's1' });
    const reviews: Record<string, { lastReviewed: string | null; repetitions: number }> = {
      a: { lastReviewed: at(1), repetitions: 1 },
      b: { lastReviewed: at(-500), repetitions: 4 },
    };
    const adopted = adoptRecordedReviews(session, (id) => reviews[id], NOW + 90_000);
    // card a: reviewed a minute into the session, as a pass. card b: reviewed long before, so it is still to do.
    expect(adopted).toMatchObject({ phase: 'studying', index: 1, side: 'front', ratings: [{ cardId: 'a', quality: 3 }] });

    // a lapse leaves no repetitions
    reviews.a = { lastReviewed: at(1), repetitions: 0 };
    expect(adoptRecordedReviews(session, (id) => reviews[id], NOW).ratings).toEqual([{ cardId: 'a', quality: 0 }]);

    // nothing to adopt: the same object comes back
    reviews.a = { lastReviewed: at(-1), repetitions: 1 };
    expect(adoptRecordedReviews(session, (id) => reviews[id], NOW)).toBe(session);
    reviews.a = { lastReviewed: null, repetitions: 0 };
    expect(adoptRecordedReviews(session, (id) => reviews[id], NOW)).toBe(session);
    expect(adoptRecordedReviews(session, () => undefined, NOW)).toBe(session);
  });

  it('adopts nothing in practice, where no review is ever saved', () => {
    const practice = startStudy(cards, { practice: true, now: NOW, sessionId: 's1' });
    expect(adoptRecordedReviews(practice, () => ({ lastReviewed: at(5), repetitions: 2 }), NOW)).toBe(practice);
  });

  it('completes the session when the last card turns out to be reviewed already', () => {
    const session = startStudy([card('only')], { practice: false, now: NOW, sessionId: 's1' });
    const adopted = adoptRecordedReviews(session, () => ({ lastReviewed: at(1), repetitions: 2 }), NOW + 61_000);
    expect(adopted).toMatchObject({ phase: 'complete', ratings: [{ cardId: 'only', quality: 3 }] });
  });

  it('recognises its own drafts only', () => {
    expect(isStudyDraft(IDLE_STUDY)).toBe(true);
    expect(isStudyDraft(startStudy(cards, { practice: false, now: NOW, sessionId: 's' }))).toBe(true);
    expect(isStudyDraft(undefined)).toBe(false);
    expect(isStudyDraft({ ...IDLE_STUDY, v: 2 })).toBe(false);
    expect(isStudyDraft({ ...IDLE_STUDY, queue: 'a' })).toBe(false);
  });

  it('rates every queued card exactly once, whatever the ratings and however often buttons are pressed twice', () => {
    fc.assert(
      fc.property(
        fc.array(fc.option(fc.integer({ min: -5000, max: 5000 }), { nil: null }), { minLength: 1, maxLength: 12 }),
        fc.array(fc.constantFrom(0, 1, 3, 5), { minLength: 12, maxLength: 12 }),
        fc.boolean(),
        (dues, qualities, practice) => {
          const deck = dues.map((due, index) => card(`c${index}`, due === null ? null : at(due)));
          let session = startStudy(deck, { practice, now: NOW, sessionId: 's' });
          const expected = practice ? deck.length : dueCards(deck, NOW).length;
          if (expected === 0) {
            expect(session).toBe(IDLE_STUDY);
            return;
          }
          let step = 0;
          while (session.phase === 'studying') {
            const id = session.queue[session.index];
            session = rateStudy(flipStudy(session), id, qualities[step] as 0 | 1 | 3 | 5, NOW + step);
            // the same press again changes nothing
            expect(rateStudy(session, id, 5, NOW)).toBe(session);
            step += 1;
          }
          expect(session.ratings.map((rating) => rating.cardId)).toEqual(session.queue);
          expect(new Set(session.queue).size).toBe(expected);
          const summary = summarizeStudy(session);
          expect(summary.reviewed).toBe(expected);
          expect(summary.counts.again + summary.counts.hard + summary.counts.good + summary.counts.easy).toBe(expected);
          expect(summary.correct).toBe(summary.counts.good + summary.counts.easy);
        },
      ),
    );
  });
});
