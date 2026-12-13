import { describe, expect, it } from 'vitest';
import { fitTagCount } from '../tagFit';
import { MAX_CARDS, MIN_CARDS, validateGeneration, type GenerationInput } from '../generationForm';
import { categoryLabel, categoryOptions, DECK_CATEGORIES } from '../deckCategories';
import { INITIAL_REVIEW, isReviewDraft, resolveReview, reviewDraftKey, shuffledOrder } from '../study/reviewPosition';

describe('fitTagCount', () => {
  it('keeps every tag when the chips take no more rows than allowed', () => {
    expect(fitTagCount([0, 0, 24, 24], 4, 2)).toBe(4);
    expect(fitTagCount([], 0, 2)).toBe(0);
  });

  it('cuts at the first chip of the first row that is too many', () => {
    // rows at 0, 24, 48: the chip at index 4 starts the third row
    expect(fitTagCount([0, 0, 24, 24, 48, 48], 6, 2)).toBe(4);
  });

  it('drops one more tag when only the "+N" chip wrapped', () => {
    // 3 tag chips on two rows, then the "+N" chip alone on a third
    expect(fitTagCount([0, 0, 24, 48], 3, 2)).toBe(2);
  });

  it('never returns more than it was given and never less than zero', () => {
    expect(fitTagCount([0, 24], 0, 1)).toBe(0);
    expect(fitTagCount([0, 24, 48], 1, 1)).toBe(0);
  });
});

describe('validateGeneration', () => {
  const base: GenerationInput = { mode: 'topic', topic: 'Cell biology', notes: '', fileIds: [], cardCount: '10' };

  it('accepts a complete form in each mode', () => {
    expect(validateGeneration(base)).toEqual({});
    expect(validateGeneration({ ...base, mode: 'notes', topic: '', notes: 'Mitochondria make ATP.' })).toEqual({});
    expect(validateGeneration({ ...base, mode: 'files', topic: '', fileIds: ['f1'] })).toEqual({});
  });

  it('checks only the fields of the chosen mode', () => {
    // An empty topic does not block notes mode, and the other way round.
    expect(validateGeneration({ ...base, mode: 'notes', topic: '', notes: 'x' })).toHaveProperty('notes');
    expect(validateGeneration({ ...base, mode: 'notes', topic: '', notes: 'x' })).not.toHaveProperty('topic');
    expect(validateGeneration({ ...base, mode: 'topic', topic: ' a ', notes: '' })).toEqual({ topic: expect.any(String) });
    expect(validateGeneration({ ...base, mode: 'files', topic: '', notes: '' })).toEqual({ fileIds: expect.any(String) });
  });

  it('wants a whole number of cards inside the limits', () => {
    for (const cardCount of ['', ' ', '4', '16', '7.5', 'abc']) {
      expect(validateGeneration({ ...base, cardCount })).toHaveProperty('cardCount');
    }
    expect(validateGeneration({ ...base, cardCount: String(MIN_CARDS) })).toEqual({});
    expect(validateGeneration({ ...base, cardCount: String(MAX_CARDS) })).toEqual({});
  });
});

describe('deck categories', () => {
  it('labels known and unknown categories', () => {
    expect(categoryLabel('math')).toBe('Math');
    expect(categoryLabel('biology')).toBe('Biology');
    expect(categoryLabel(null)).toBe('');
  });

  it('adds a category the list does not know, so a dropdown shows what the deck has', () => {
    expect(categoryOptions('math')).toBe(DECK_CATEGORIES);
    expect(categoryOptions(null)).toBe(DECK_CATEGORIES);
    expect(categoryOptions('biology').at(-1)).toEqual({ value: 'biology', label: 'Biology' });
  });
});

describe('review position', () => {
  const cards = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('has one draft per deck', () => {
    expect(reviewDraftKey('d1')).toBe('flashcard-review:d1');
  });

  it('starts at the first card in deck order', () => {
    expect(resolveReview(cards, INITIAL_REVIEW)).toEqual({ cards, index: 0 });
  });

  it('finds the saved card by id, wherever it is now', () => {
    expect(resolveReview(cards, { ...INITIAL_REVIEW, cardId: 'c' }).index).toBe(2);
    expect(resolveReview([{ id: 'c' }, { id: 'a' }], { ...INITIAL_REVIEW, cardId: 'c' }).index).toBe(0);
    // the saved card was deleted: back to the start
    expect(resolveReview(cards, { ...INITIAL_REVIEW, cardId: 'gone' }).index).toBe(0);
  });

  it('follows a shuffled order, skips ids that are gone and appends new cards', () => {
    const resolved = resolveReview(cards, { v: 1, cardId: 'a', side: 'back', order: ['c', 'gone', 'a', 'c'] });
    expect(resolved.cards.map((card) => card.id)).toEqual(['c', 'a', 'b']);
    expect(resolved.index).toBe(1);
  });

  it('shuffles to a different order with the same cards', () => {
    const ids = ['a', 'b', 'c', 'd'];
    // a "random" that would leave the order untouched
    const same = shuffledOrder(ids, () => 0.999999);
    expect(same).not.toEqual(ids);
    expect([...same].sort()).toEqual(ids);
    expect(shuffledOrder(['a'])).toEqual(['a']);
    expect(shuffledOrder([])).toEqual([]);
  });

  it('recognises its own drafts only', () => {
    expect(isReviewDraft(INITIAL_REVIEW)).toBe(true);
    expect(isReviewDraft({ v: 1, cardId: 'a', side: 'back', order: ['a'] })).toBe(true);
    expect(isReviewDraft(null)).toBe(false);
    expect(isReviewDraft({ v: 2, cardId: null, side: 'front', order: null })).toBe(false);
    expect(isReviewDraft({ v: 1, cardId: 3, side: 'front', order: null })).toBe(false);
  });
});
