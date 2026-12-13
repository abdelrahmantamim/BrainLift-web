import { describe, expect, it } from 'vitest';
import type { ConflictCopy, SyncConflict } from '@/sync/contract';
import {
  bannerSentence,
  conflictTitle,
  copyHeading,
  fieldViews,
  questionOrderDiffers,
  questionRows,
  reasonSentence,
  relativeTime,
} from './conflictView';

function copy(id: string, data: Record<string, unknown>, extra: Partial<ConflictCopy> = {}): ConflictCopy {
  return { id, label: id === 'current' ? 'Current version' : 'Chrome on Windows', at: '2026-01-01T10:00:00.000Z', deleted: false, data, ...extra };
}

function conflict(entity: SyncConflict['entity'], copies: ConflictCopy[], extra: Partial<SyncConflict> = {}): SyncConflict {
  return {
    id: 'c1',
    entity,
    entityId: 'e1',
    deckId: entity === 'card' ? 'd1' : null,
    section: entity === 'quiz' ? 'quizzes' : 'flashcards',
    reason: 'edit_edit',
    fields: [],
    copies,
    createdAt: '2026-01-01T10:00:00.000Z',
    ...extra,
  };
}

const q = (id: string, question: string, extra: Record<string, unknown> = {}) => ({
  id,
  question,
  options: ['A', 'B'],
  correctAnswer: 0,
  ...extra,
});

describe('fieldViews', () => {
  it('shows question and answer for a card and marks only the field that differs', () => {
    const c = conflict('card', [
      copy('current', { question: 'What is osmosis?', answer: 'Water moving', citation: null }),
      copy('cand-1', { question: 'What is osmosis?', answer: 'Diffusion of water', citation: null }),
    ]);
    expect(fieldViews(c, c.copies[0])).toEqual([
      { key: 'question', label: 'Question', value: 'What is osmosis?', differs: false },
      { key: 'answer', label: 'Answer', value: 'Water moving', differs: true },
    ]);
    expect(fieldViews(c, c.copies[1]).map((field) => [field.key, field.differs])).toEqual([
      ['question', false],
      ['answer', true],
    ]);
  });

  it('marks a candidate relative to the current copy, and the current copy if any candidate disagrees', () => {
    const c = conflict('deck', [
      copy('current', { name: 'Biology', category: 'Science' }),
      copy('a', { name: 'Biology 101', category: 'Science' }),
      copy('b', { name: 'Biology', category: 'School' }),
    ]);
    const differs = (index: number) => Object.fromEntries(fieldViews(c, c.copies[index]).map((field) => [field.key, field.differs]));
    expect(differs(0)).toEqual({ name: true, category: true });
    expect(differs(1)).toEqual({ name: true, category: false });
    expect(differs(2)).toEqual({ name: false, category: true });
  });

  it('adds an optional field only when it differs or the server named it', () => {
    const same = conflict('card', [copy('current', { question: 'Q', answer: 'A', citation: 'p. 4' }), copy('x', { question: 'Q2', answer: 'A', citation: 'p. 4' })]);
    expect(fieldViews(same, same.copies[0]).map((field) => field.key)).toEqual(['question', 'answer']);

    const differing = conflict('card', [copy('current', { question: 'Q', answer: 'A', citation: 'p. 4' }), copy('x', { question: 'Q', answer: 'A', citation: 'p. 9' })]);
    expect(fieldViews(differing, differing.copies[1])).toContainEqual({ key: 'citation', label: 'Source', value: 'p. 9', differs: true });

    const named = conflict('quiz', [copy('current', { title: 'T', description: null, difficulty: 'easy' }), copy('x', { title: 'T2', description: null, difficulty: 'easy' })], {
      fields: ['title', 'difficulty'],
    });
    expect(fieldViews(named, named.copies[0]).map((field) => field.key)).toEqual(['title', 'description', 'difficulty']);
  });

  it('treats null, undefined and an empty string as the same empty value', () => {
    const c = conflict('deck', [copy('current', { name: 'N', category: null }), copy('x', { name: 'N2', category: '' }), copy('y', { name: 'N3' })]);
    for (const each of c.copies) {
      const category = fieldViews(c, each).find((field) => field.key === 'category');
      expect(category).toMatchObject({ value: '', differs: false });
    }
  });

  it('compares tags as a set', () => {
    const c = conflict('deck', [copy('current', { name: 'N', category: null, tags: ['a', 'b'] }), copy('x', { name: 'M', category: null, tags: ['b', 'a'] })]);
    expect(fieldViews(c, c.copies[1]).map((field) => field.key)).toEqual(['name', 'category']);
  });
});

describe('questionRows', () => {
  const current = copy('current', { title: 'Quiz', questions: [q('1', 'One'), q('2', 'Two'), q('3', 'Three')] });

  it('describes a candidate as added / changed / removed against the current copy', () => {
    const candidate = copy('cand', {
      title: 'Quiz',
      questions: [q('1', 'One'), q('2', 'Two, reworded'), q('4', 'Four')],
    });
    const c = conflict('quiz', [current, candidate]);
    expect(questionRows(c, candidate).map((row) => [row.key, row.number, row.status])).toEqual([
      ['1', 1, 'same'],
      ['2', 2, 'changed'],
      ['4', 3, 'added'],
      ['removed:3', null, 'removed'],
    ]);
  });

  it('notices a changed option, correct answer or explanation', () => {
    const candidate = copy('cand', {
      questions: [q('1', 'One', { options: ['A', 'C'] }), q('2', 'Two', { correctAnswer: 1 }), q('3', 'Three', { explanation: 'because' })],
    });
    const c = conflict('quiz', [current, candidate]);
    expect(questionRows(c, candidate).map((row) => row.status)).toEqual(['changed', 'changed', 'changed']);
  });

  it('marks on the current copy the questions another copy would change or remove', () => {
    const a = copy('a', { questions: [q('1', 'One'), q('2', 'Two!'), q('3', 'Three')] });
    const b = copy('b', { questions: [q('1', 'One'), q('2', 'Two')] });
    const c = conflict('quiz', [current, a, b]);
    expect(questionRows(c, current).map((row) => [row.key, row.status])).toEqual([
      ['1', 'same'],
      ['2', 'differs'],
      ['3', 'differs'],
    ]);
  });

  it('does not count a "deleted" candidate as disputing every question', () => {
    const deleted = copy('gone', { questions: [] }, { deleted: true });
    const c = conflict('quiz', [current, deleted]);
    expect(questionRows(c, current).every((row) => row.status === 'same')).toBe(true);
  });

  it('copes with a copy that has no questions array', () => {
    const c = conflict('quiz', [current, copy('cand', {})]);
    expect(questionRows(c, c.copies[1]).map((row) => row.status)).toEqual(['removed', 'removed', 'removed']);
  });

  it('detects a pure reorder', () => {
    const reordered = copy('cand', { questions: [q('2', 'Two'), q('1', 'One'), q('3', 'Three')] });
    const c = conflict('quiz', [current, reordered]);
    expect(questionRows(c, reordered).every((row) => row.status === 'same')).toBe(true);
    expect(questionOrderDiffers(c, reordered)).toBe(true);
    expect(questionOrderDiffers(c, current)).toBe(false);
    // Dropping a question is not a reorder of the ones that remain.
    const shorter = conflict('quiz', [current, copy('x', { questions: [q('1', 'One'), q('3', 'Three')] })]);
    expect(questionOrderDiffers(shorter, shorter.copies[1])).toBe(false);
  });
});

describe('wording', () => {
  it('names the item from its content', () => {
    expect(conflictTitle(conflict('card', [copy('current', { question: 'What is osmosis?' })]))).toBe('Card: What is osmosis?');
    expect(conflictTitle(conflict('deck', [copy('current', { name: 'Biology' })]))).toBe('Deck: Biology');
    expect(conflictTitle(conflict('quiz', [copy('current', { title: 'Midterm' })]))).toBe('Quiz: Midterm');
    expect(conflictTitle(conflict('quiz', [copy('current', {})]))).toBe('Quiz');
  });

  it('shortens a very long title', () => {
    const title = conflictTitle(conflict('card', [copy('current', { question: 'x'.repeat(300) })]));
    expect(title.length).toBeLessThan(100);
    expect(title.endsWith('…')).toBe(true);
  });

  it('labels each copy by device, and says when a copy is a deletion', () => {
    expect(copyHeading(copy('current', {}))).toBe('Current version');
    expect(copyHeading(copy('x', {}, { label: 'Chrome on Windows' }))).toBe('Chrome on Windows');
    expect(copyHeading(copy('x', {}, { label: 'Safari on iPhone', deleted: true }))).toBe('Deleted on Safari on iPhone');
    expect(copyHeading(copy('current', {}, { deleted: true }))).toBe('Current version (deleted)');
    expect(copyHeading(copy('x', {}, { label: '' }))).toBe('Another device');
  });

  it('explains each reason in a sentence', () => {
    expect(reasonSentence(conflict('card', [], { reason: 'edit_edit' }))).toContain('more than one device');
    expect(reasonSentence(conflict('card', [], { reason: 'edit_delete' }))).toContain('deleted on one device');
    expect(reasonSentence(conflict('card', [], { reason: 'delete_edit' }))).toContain('deleted on one device');
    expect(reasonSentence(conflict('deck', [], { reason: 'parent_deleted' }))).toContain('brought back');
    expect(reasonSentence(conflict('quiz', [], { reason: 'create_collision' }))).toContain('different content');
  });

  it('writes the banner sentence for one item or several', () => {
    const one = conflict('card', []);
    expect(bannerSentence([one])).toBe('Two devices changed the same card. Nothing was lost — choose which to keep.');
    expect(bannerSentence([conflict('quiz', [])])).toContain('the same quiz');
    expect(bannerSentence([one, one])).toContain('Nothing was lost');
  });
});

describe('relativeTime', () => {
  const now = Date.parse('2026-06-15T12:00:00.000Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('reads like speech', () => {
    expect(relativeTime(ago(5_000), now)).toBe('just now');
    expect(relativeTime(ago(60_000), now)).toBe('1 minute ago');
    expect(relativeTime(ago(5 * 60_000), now)).toBe('5 minutes ago');
    expect(relativeTime(ago(2 * 3_600_000), now)).toBe('2 hours ago');
    expect(relativeTime(ago(24 * 3_600_000), now)).toBe('1 day ago');
    expect(relativeTime(ago(3 * 24 * 3_600_000), now)).toBe('3 days ago');
  });

  it('falls back to a date for old copies', () => {
    expect(relativeTime(ago(90 * 24 * 3_600_000), now)).toMatch(/2026/);
  });

  it('never speaks of the future when a device clock is ahead', () => {
    expect(relativeTime(new Date(now + 3_600_000).toISOString(), now)).toBe('just now');
  });

  it('is empty for a missing or unreadable time', () => {
    expect(relativeTime(null, now)).toBe('');
    expect(relativeTime('not a date', now)).toBe('');
  });
});
