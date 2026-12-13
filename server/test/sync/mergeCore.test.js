/**
 * The merge rules of docs/OFFLINE_SYNC.md, one test per rule and per table row.
 * Section numbers in the test names are the section numbers of that document.
 */
import { describe, it, expect } from 'vitest';
import {
  FIELD_CLASSES,
  deepEqual,
  deriveId,
  mergeQuestions,
  mergeTags,
  normalizeConflict,
  normalizeQuestions,
  validateOp,
  viewConflict,
} from '../../sync/mergeCore.js';
import { makeWorld, q, T, uid, USER } from './world.js';

describe('equality used by every rule', () => {
  it('ignores object key order', () => {
    expect(deepEqual({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 })).toBe(true);
  });
  it('treats null, undefined and a missing key as the same value', () => {
    expect(deepEqual({ a: null }, {})).toBe(true);
    expect(deepEqual({ a: undefined, b: 1 }, { b: 1, c: null })).toBe(true);
    expect(deepEqual(null, undefined)).toBe(true);
  });
  it('compares strings exactly', () => {
    expect(deepEqual('Mitosis', 'mitosis')).toBe(false);
    expect(deepEqual('a ', 'a')).toBe(false);
    expect(deepEqual('', null)).toBe(false);
    expect(deepEqual('1', 1)).toBe(false);
  });
  it('keeps array order significant', () => {
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual([null], [])).toBe(false);
  });
  it('derives stable, UUID-shaped ids', () => {
    const id = deriveId('op-1', 'candidate');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveId('op-1', 'candidate')).toBe(id);
    expect(deriveId('op-1', 'conflict')).not.toBe(id);
    expect(deriveId('op-2', 'candidate')).not.toBe(id);
  });
});

describe('§3 question ids', () => {
  it('keeps explicit ids and turns numbers into strings', () => {
    expect(normalizeQuestions([{ id: 7, question: 'a' }, { id: 'x', question: 'b' }]).map((item) => item.id)).toEqual(['7', 'x']);
  });
  it('gives a question without an id a deterministic one', () => {
    const list = [{ question: 'a' }, { question: 'b' }];
    expect(normalizeQuestions(list).map((item) => item.id)).toEqual(['1', '2']);
    expect(normalizeQuestions(list)).toEqual(normalizeQuestions(list));
  });
  it('never hands out the same id twice in one quiz', () => {
    const ids = normalizeQuestions([{ id: 2, question: 'a' }, { question: 'b' }, { id: 2, question: 'c' }]).map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe('2');
  });
});

describe('§5 field classes', () => {
  it('classifies every synced field', () => {
    expect(FIELD_CLASSES.deck).toMatchObject({ name: 'content', category: 'content', tags: 'set', language: 'order', fileId: 'fixed', fileName: 'fixed', createdAt: 'fixed' });
    expect(FIELD_CLASSES.card).toMatchObject({ question: 'content', answer: 'content', citation: 'content', position: 'order', easeFactor: 'schedule', interval: 'schedule', repetitions: 'schedule', nextDue: 'schedule', lastReviewed: 'schedule', deckId: 'fixed', createdAt: 'fixed' });
    expect(FIELD_CLASSES.quiz).toMatchObject({ title: 'content', description: 'content', category: 'content', difficulty: 'content', questions: 'list', tags: 'set', sourceType: 'fixed', createdAt: 'fixed' });
  });

  describe('content', () => {
    it('takes the new value when the server value equals base', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      const result = await w.device('B').patch('deck', deckId, { name: 'Biology II' }, { name: 'Biology' });
      expect(result.status).toBe('applied');
      expect((await w.live('deck', deckId)).name).toBe('Biology II');
    });
    it('does nothing when the server already has the new value', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      await w.device('B').patch('deck', deckId, { name: 'Biology II' }, { name: 'Biology' });
      const result = await w.device('C').patch('deck', deckId, { name: 'Biology II' }, { name: 'Biology' });
      expect(result.status).toBe('noop');
      expect(await w.conflicts()).toEqual([]);
    });
    it('conflicts when the server value is neither base nor the new value', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      await w.device('B').patch('deck', deckId, { name: 'Bio (B)' }, { name: 'Biology' });
      const result = await w.device('C').patch('deck', deckId, { name: 'Bio (C)' }, { name: 'Biology' });
      expect(result.status).toBe('conflict');
      expect((await w.live('deck', deckId)).name).toBe('Bio (B)');
      expect(result.conflict.candidates[0].data.name).toBe('Bio (C)');
    });
  });

  describe('set (tags)', () => {
    it('combines additions and removals from both sides', () => {
      expect(mergeTags(['exam', 'hard', 'new-on-server'], ['exam', 'mine'], ['exam', 'hard'])).toEqual(['exam', 'new-on-server', 'mine']);
    });
    it('never conflicts, whatever both sides did', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      await w.device('B').patch('deck', deckId, { tags: ['exam', 'b'] }, { tags: ['exam'] });
      const result = await w.device('C').patch('deck', deckId, { tags: ['c'] }, { tags: ['exam'] });
      expect(result.status).toBe('merged');
      expect((await w.live('deck', deckId)).tags).toEqual(['b', 'c']);
      expect(await w.conflicts()).toEqual([]);
    });
    it('keeps the order the device sent when the merge leaves exactly its tags (undo of removing a tag)', async () => {
      // "biology" was removed and the removal undone: it goes back in front, not to the end.
      expect(mergeTags(['exam week'], ['biology', 'exam week'], ['exam week'])).toEqual(['biology', 'exam week']);
      expect(mergeTags(['a', 'c'], ['a', 'b', 'c'], ['a', 'c'])).toEqual(['a', 'b', 'c']);
      // Somebody else's tag is still merged in, after the ones already stored.
      expect(mergeTags(['exam week', 'theirs'], ['biology', 'exam week'], ['exam week'])).toEqual(['exam week', 'theirs', 'biology']);

      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      const device = w.device('B');
      expect((await device.patch('deck', deckId, { tags: ['exam', 'later'] }, { tags: ['exam'] })).status).toBe('applied');
      expect((await device.patch('deck', deckId, { tags: ['later'] }, { tags: ['exam', 'later'] })).status).toBe('applied');
      const undone = await device.patch('deck', deckId, { tags: ['exam', 'later'] }, { tags: ['later'] });
      expect(undone.status).toBe('applied');
      expect((await w.live('deck', deckId)).tags).toEqual(['exam', 'later']);
    });
    it('unites the sets when there is no base to tell a removal from an addition', () => {
      expect(mergeTags(['a', 'b'], ['b', 'c'], undefined)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('order (card position, deck language)', () => {
    it('lets the most recently received value win, silently', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      expect((await w.device('B').patch('card', cardIds[0], { position: 5 }, { position: 1 })).status).toBe('applied');
      expect((await w.device('C').patch('card', cardIds[0], { position: 9 }, { position: 1 })).status).toBe('applied');
      expect((await w.live('card', cardIds[0])).position).toBe(9);
      await w.device('B').patch('deck', deckId, { language: 'fr' }, { language: null });
      await w.device('C').patch('deck', deckId, { language: 'de' }, { language: null });
      expect((await w.live('deck', deckId)).language).toBe('de');
      expect(await w.conflicts()).toEqual([]);
    });
  });

  describe('schedule', () => {
    it('is not changed by a patch', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      const result = await w.device('B').patch('card', cardIds[0], { easeFactor: 1.3, interval: 99, repetitions: 9, nextDue: T(999), lastReviewed: T(5) }, {});
      expect(result.status).toBe('noop');
      expect(await w.live('card', cardIds[0])).toMatchObject({ easeFactor: 2.5, interval: 1, repetitions: 0, lastReviewed: null });
    });
    it('is set by the review with the latest reviewedAt, whatever order reviews arrive in', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      const late = await w.device('B').review(cardIds[0], T(30), { interval: 6, repetitions: 2 });
      const early = await w.device('C').review(cardIds[0], T(10), { interval: 1, repetitions: 1 });
      expect(late.status).toBe('applied');
      expect(early.status).toBe('merged');
      expect(await w.live('card', cardIds[0])).toMatchObject({ interval: 6, repetitions: 2, lastReviewed: T(30) });
    });
    it('keeps every review in the log, including the ones that did not set the schedule', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').review(cardIds[0], T(30));
      await w.device('C').review(cardIds[0], T(10));
      await w.device('B').review(cardIds[0], T(20));
      expect(w.state().reviewLog.map((entry) => entry.reviewedAt)).toEqual([T(30), T(10), T(20)]);
    });
    it('moves the deck\'s lastReviewed forward with a review', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').review(cardIds[0], T(30));
      await w.device('B').review(cardIds[0], T(10));
      expect((await w.live('deck', deckId)).lastReviewed).toBe(T(30));
    });
    it('still records a review for a card that is in the trash, and keeps the schedule for when it returns', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
      const result = await w.device('C').review(cardIds[0], T(30), { interval: 6 });
      expect(result.status).toBe('noop');
      expect(w.state().reviewLog).toHaveLength(1);
      await w.device('B').put('card', cardIds[0], { deckId: uid(), question: 'Q1', answer: 'A1' });
      expect(await w.live('card', cardIds[0])).toMatchObject({ interval: 6, lastReviewed: T(30) });
    });
  });

  describe('fixed', () => {
    it('ignores later values of deckId, createdAt, sourceType, fileId and fileName', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      const other = await w.seedDeck();
      const before = await w.live('card', cardIds[0]);
      expect((await w.device('B').patch('card', cardIds[0], { deckId: other.deckId, createdAt: T(999) }, {})).status).toBe('noop');
      expect(await w.live('card', cardIds[0])).toEqual(before);
      const deckBefore = await w.live('deck', deckId);
      await w.device('B').patch('deck', deckId, { fileId: uid(), fileName: 'x.pdf', createdAt: T(999) }, {});
      expect(await w.live('deck', deckId)).toEqual(deckBefore);
      const quizId = await w.seedQuiz();
      await w.device('B').patch('quiz', quizId, { sourceType: 'files', createdAt: T(999) }, {});
      expect((await w.live('quiz', quizId)).sourceType).toBe('manual');
    });
  });

  describe('a patch is evaluated field by field', () => {
    it('applies as "applied" when no field conflicts', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { question: 'Q1 (B)' }, { question: 'Q1' });
      const result = await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      expect(result.status).toBe('applied');
      expect(await w.live('card', cardIds[0])).toMatchObject({ question: 'Q1 (B)', answer: 'A1 (C)' });
    });
    it('applies none of the content fields when any of them conflicts, and offers the whole intended copy', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { question: 'Q1 (B)' }, { question: 'Q1' });
      const result = await w.device('C').patch('card', cardIds[0], { question: 'Q1 (C)', answer: 'A1 (C)' }, { question: 'Q1', answer: 'A1' });
      expect(result.status).toBe('conflict');
      expect(await w.live('card', cardIds[0])).toMatchObject({ question: 'Q1 (B)', answer: 'A1' });
      expect(result.conflict.candidates[0].data).toMatchObject({ question: 'Q1 (C)', answer: 'A1 (C)', citation: null });
      expect(result.conflict.fields).toEqual(['question', 'answer']);
    });
    it('still applies the set and order fields of a patch whose content conflicts', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      await w.device('B').patch('deck', deckId, { name: 'Bio (B)' }, { name: 'Biology' });
      const result = await w.device('C').patch('deck', deckId, { name: 'Bio (C)', tags: ['exam', 'c'], language: 'es' }, { name: 'Biology', tags: ['exam'], language: null });
      expect(result.status).toBe('conflict');
      expect(await w.live('deck', deckId)).toMatchObject({ name: 'Bio (B)', tags: ['exam', 'c'], language: 'es' });
    });
  });
});

describe('§5.1 quiz questions', () => {
  const base = [q('a', 'A?'), q('b', 'B?'), q('c', 'C?')];
  const ids = (result) => result.value.map((item) => item.id);

  it('keeps a question added on either side', () => {
    const result = mergeQuestions([...base, q('server', 'S?')], [...base, q('device', 'D?')], base);
    expect(result.conflict).toBe(false);
    expect(ids(result)).toEqual(['a', 'b', 'c', 'device', 'server']);
  });
  it('removes a question removed on one side and untouched on the other', () => {
    expect(ids(mergeQuestions(base, [base[0], base[2]], base))).toEqual(['a', 'c']);
    expect(ids(mergeQuestions([base[0], base[2]], base, base))).toEqual(['a', 'c']);
  });
  it('takes an edit made on one side only', () => {
    const edited = [base[0], q('b', 'B, improved?'), base[2]];
    expect(mergeQuestions(base, edited, base).value[1].question).toBe('B, improved?');
    expect(mergeQuestions(edited, base, base).value[1].question).toBe('B, improved?');
  });
  it('conflicts when the same question was edited differently on both sides', () => {
    expect(mergeQuestions([base[0], q('b', 'server'), base[2]], [base[0], q('b', 'device'), base[2]], base).conflict).toBe(true);
  });
  it('does not conflict when both sides made the same edit', () => {
    const edited = [base[0], q('b', 'same'), base[2]];
    expect(mergeQuestions(edited, edited, base)).toEqual({ conflict: false, value: edited });
  });
  it('conflicts when a question was edited on one side and removed on the other', () => {
    expect(mergeQuestions([base[0], base[2]], [base[0], q('b', 'device'), base[2]], base).conflict).toBe(true);
    expect(mergeQuestions([base[0], q('b', 'server'), base[2]], [base[0], base[2]], base).conflict).toBe(true);
  });
  it('uses the one order that changed when only one side reordered', () => {
    const reordered = [base[2], base[0], base[1]];
    expect(ids(mergeQuestions(base, reordered, base))).toEqual(['c', 'a', 'b']);
    expect(ids(mergeQuestions(reordered, base, base))).toEqual(['c', 'a', 'b']);
  });
  it('uses the incoming order when both reordered, keeping unmentioned questions after their previous neighbour', () => {
    const server = [base[1], q('s', 'S?'), base[0], base[2]]; // b s a c — reordered, and s added after b
    const device = [base[2], base[1], base[0]]; // c b a
    expect(ids(mergeQuestions(server, device, base))).toEqual(['c', 'b', 's', 'a']);
  });
  it('keeps the questions the server has when a put arrives with no base', () => {
    const result = mergeQuestions(base, [q('z', 'Z?')], undefined);
    expect(result.conflict).toBe(false);
    // With no previous neighbour in its own list, the newcomer keeps its place: first.
    expect(ids(result)).toEqual(['z', 'a', 'b', 'c']);
  });
  it('puts the whole quiz in conflict when one question diverged', async () => {
    const w = makeWorld();
    const quizId = await w.seedQuiz(base);
    await w.device('B').patch('quiz', quizId, { questions: [base[0], q('b', 'B from B'), base[2]] }, { questions: base });
    const result = await w.device('C').patch('quiz', quizId, { questions: [base[0], q('b', 'B from C'), base[2]] }, { questions: base });
    expect(result.status).toBe('conflict');
    expect(result.conflict).toMatchObject({ entity: 'quiz', entityId: quizId, fields: ['questions'] });
    expect((await w.live('quiz', quizId)).questions[1].question).toBe('B from B');
  });
  it('merges edits to different questions silently', async () => {
    const w = makeWorld();
    const quizId = await w.seedQuiz(base);
    await w.device('B').patch('quiz', quizId, { questions: [q('a', 'A from B'), base[1], base[2]] }, { questions: base });
    const result = await w.device('C').patch('quiz', quizId, { questions: [base[0], base[1], q('c', 'C from C')] }, { questions: base });
    expect(result.status).toBe('merged');
    expect((await w.live('quiz', quizId)).questions.map((item) => item.question)).toEqual(['A from B', 'B?', 'C from C']);
  });
});

describe('§5.2 creating (put)', () => {
  it('creates the item when the id does not exist', async () => {
    const w = makeWorld();
    const id = uid();
    const result = await w.device('A').put('deck', id, { name: 'New' });
    expect(result.status).toBe('applied');
    expect(result.record).toMatchObject({ entity: 'deck', id, deleted: false, version: 1 });
    expect(await w.live('deck', id)).toMatchObject({ name: 'New', tags: [], category: null });
  });
  it('is a no-op when the id exists with identical content', async () => {
    const w = makeWorld();
    const { cardIds, deckId } = await w.seedDeck();
    const result = await w.device('B').put('card', cardIds[0], { deckId, question: 'Q1', answer: 'A1', position: 1 });
    expect(result.status).toBe('noop');
  });
  it('conflicts wherever the content differs when the id already exists', async () => {
    const w = makeWorld();
    const { cardIds, deckId } = await w.seedDeck();
    const result = await w.device('B').put('card', cardIds[0], { deckId, question: 'Q1', answer: 'different' });
    expect(result.status).toBe('conflict');
    expect(result.conflict).toMatchObject({ reason: 'create_collision', fields: ['answer'] });
    expect((await w.live('card', cardIds[0])).answer).toBe('A1');
  });
  it('restores an item that is in the trash, keeping its review schedule', async () => {
    const w = makeWorld();
    const { cardIds, deckId } = await w.seedDeck();
    await w.device('A').review(cardIds[0], T(5), { easeFactor: 2.8, interval: 6, repetitions: 2 });
    await w.device('A').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
    expect(await w.live('card', cardIds[0])).toBeNull();
    const result = await w.device('A').put('card', cardIds[0], { deckId, question: 'Q1', answer: 'A1', position: 1 });
    expect(result.status).toBe('applied');
    expect(await w.live('card', cardIds[0])).toMatchObject({ question: 'Q1', easeFactor: 2.8, interval: 6, repetitions: 2, lastReviewed: T(5) });
    expect(await w.trashed('card', cardIds[0])).toBeNull();
  });
  it('restores a deck together with the cards that were deleted with it', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
    await w.device('A').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' }, [cardIds[1]]: { question: 'Q2', answer: 'A2' } } });
    await w.device('A').put('deck', deckId, { name: 'Biology', category: 'science' });
    expect(await w.live('card', cardIds[0])).not.toBeNull();
    expect(await w.live('card', cardIds[1])).not.toBeNull();
  });
  it('does not overwrite a trashed copy that differs: it is restored and the put becomes a candidate', async () => {
    const w = makeWorld();
    const { cardIds, deckId } = await w.seedDeck();
    await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
    await w.device('B').remove('card', cardIds[0], { question: 'Q1', answer: 'A1 (B)', citation: null });
    const result = await w.device('A').put('card', cardIds[0], { deckId, question: 'Q1', answer: 'A1' });
    expect(result.status).toBe('conflict');
    expect((await w.live('card', cardIds[0])).answer).toBe('A1 (B)');
    expect(result.conflict.candidates[0].data.answer).toBe('A1');
  });
  it('gives a card created without a position the next one in its deck', async () => {
    const w = makeWorld();
    const { deckId } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
    const id = uid();
    await w.device('B').put('card', id, { deckId, question: 'Q3', answer: 'A3' });
    expect((await w.live('card', id)).position).toBe(3);
  });
});

describe('§5.3 deleting', () => {
  const seen = { question: 'Q1', answer: 'A1', citation: null };

  it('is applied when every content field still equals base, and the item goes to the trash', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    const result = await w.device('B').remove('card', cardIds[0], seen);
    expect(result.status).toBe('applied');
    expect(result.record).toMatchObject({ deleted: true, data: { question: 'Q1' } });
    expect(await w.trashed('card', cardIds[0])).toMatchObject({ question: 'Q1', answer: 'A1' });
  });
  it('for a deck, needs every live card to be in base.cards with the same question and answer', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
    const result = await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' }, [cardIds[1]]: { question: 'Q2', answer: 'A2' } } });
    expect(result.status).toBe('applied');
    expect(await w.trashed('deck', deckId)).not.toBeNull();
    expect(await w.trashed('card', cardIds[0])).not.toBeNull();
    expect(await w.trashed('card', cardIds[1])).not.toBeNull();
    expect(result.records.filter((record) => record.deleted)).toHaveLength(3);
  });
  it('is a no-op for something that is already deleted', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('B').remove('card', cardIds[0], seen);
    expect((await w.device('C').remove('card', cardIds[0], seen)).status).toBe('noop');
    expect((await w.device('C').remove('card', uid(), seen)).status).toBe('noop');
  });
  it('is a no-op to edit something into the value it already has', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    expect((await w.device('B').patch('card', cardIds[0], { question: 'Q1' }, { question: 'Q0' })).status).toBe('noop');
  });

  describe('low-confidence cases become conflicts', () => {
    it('delete arrives, but the item was edited elsewhere since the deleter saw it → item stays, candidate "deleted"', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      const result = await w.device('C').remove('card', cardIds[0], seen);
      expect(result.status).toBe('conflict');
      expect((await w.live('card', cardIds[0])).answer).toBe('A1 (B)');
      expect(result.conflict).toMatchObject({ reason: 'edit_delete', current: { deleted: false } });
      expect(result.conflict.candidates).toMatchObject([{ deleted: true, deviceLabel: 'C' }]);
    });
    it('delete arrives for a deck that gained a card elsewhere → deck stays, same conflict', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      const added = uid();
      await w.device('B').put('card', added, { deckId, question: 'Q2', answer: 'A2' });
      const result = await w.device('C').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      expect(result.status).toBe('conflict');
      expect(result.conflict).toMatchObject({ entity: 'deck', reason: 'edit_delete' });
      expect(await w.live('deck', deckId)).not.toBeNull();
      expect(await w.live('card', added)).not.toBeNull();
    });
    it('delete arrives for a deck one of whose cards changed elsewhere → deck stays, same conflict', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      const result = await w.device('C').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      expect(result.status).toBe('conflict');
      expect(await w.live('card', cardIds[0])).not.toBeNull();
    });
    it('delete arrives for a deck that has a card with an unresolved conflict → deck stays', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      const result = await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1 (B)' } } });
      expect(result.status).toBe('conflict');
      expect(await w.live('deck', deckId)).not.toBeNull();
    });
    it('delete arrives for an item that has an unresolved conflict → item stays, "deleted" joins the candidates', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      const result = await w.device('D').remove('card', cardIds[0], { ...seen, answer: 'A1 (B)' });
      expect(result.status).toBe('conflict');
      expect(result.conflict.candidates.map((candidate) => [candidate.deviceLabel, candidate.deleted])).toEqual([['C', false], ['D', true]]);
    });
    it('edit arrives for an item that is in the trash → item stays deleted, candidate is the trashed copy with the edit applied', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').remove('card', cardIds[0], seen);
      const result = await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      expect(result.status).toBe('conflict');
      expect(await w.live('card', cardIds[0])).toBeNull();
      expect(result.conflict).toMatchObject({ reason: 'delete_edit', current: { deleted: true, deviceLabel: 'B' } });
      expect(result.conflict.candidates[0]).toMatchObject({ deleted: false, deviceLabel: 'C', data: { question: 'Q1', answer: 'A1 (C)' } });
    });
    it('a card is created in a deck that is in the trash → deck and cards restored, card applied, conflict on the deck', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      const added = uid();
      const result = await w.device('C').put('card', added, { deckId, question: 'Q2', answer: 'A2' });
      expect(result.status).toBe('applied');
      expect(await w.live('deck', deckId)).not.toBeNull();
      expect(await w.live('card', cardIds[0])).not.toBeNull();
      expect(await w.live('card', added)).toMatchObject({ question: 'Q2' });
      const [conflict] = await w.conflicts();
      expect(conflict).toMatchObject({ entity: 'deck', entityId: deckId, reason: 'parent_deleted', current: { deleted: false } });
      expect(conflict.candidates).toMatchObject([{ deleted: true, deviceLabel: 'B' }]);
      expect(result.conflict.id).toBe(conflict.id);
    });
    it('a card is edited in a deck that is in the trash → deck and cards restored, edit applied, conflict on the deck', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      const result = await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      expect(result.status).toBe('applied');
      expect(await w.live('card', cardIds[0])).toMatchObject({ answer: 'A1 (C)' });
      expect(await w.conflicts()).toMatchObject([{ entity: 'deck', reason: 'parent_deleted' }]);
    });
    it('the device that deleted a deck brings it back itself → restored without a conflict', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      await w.device('B').put('card', cardIds[0], { deckId, question: 'Q1', answer: 'A1' });
      expect(await w.live('deck', deckId)).not.toBeNull();
      expect(await w.conflicts()).toEqual([]);
    });
    it('put for an id that already exists with different content → conflict', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      const result = await w.device('B').put('deck', deckId, { name: 'Something else' });
      expect(result.status).toBe('conflict');
      expect(result.conflict.reason).toBe('create_collision');
    });
    it('a patch arrives without base for a field whose server value differs → conflict', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      const result = await w.device('B').patch('deck', deckId, { name: 'No base' });
      expect(result.status).toBe('conflict');
      expect((await w.live('deck', deckId)).name).toBe('Biology');
    });
    it('a delete without base is never applied over content', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck();
      expect((await w.device('B').remove('deck', deckId)).status).toBe('conflict');
      expect(await w.live('deck', deckId)).not.toBeNull();
    });
  });

  it('keeps tags and ordering sent for a deleted item on the trashed copy', async () => {
    const w = makeWorld();
    const { deckId } = await w.seedDeck([]);
    await w.device('B').remove('deck', deckId, { name: 'Biology', category: 'science', cards: {} });
    const result = await w.device('C').patch('deck', deckId, { tags: ['exam', 'late'] }, { tags: ['exam'] });
    expect(result.status).toBe('merged');
    expect((await w.trashed('deck', deckId)).tags).toEqual(['exam', 'late']);
  });
});

describe('§6 conflicts', () => {
  async function threeWay() {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    const cardId = cardIds[0];
    await w.device('A').patch('card', cardId, { answer: 'from A' }, { answer: 'A1' });
    await w.device('B').patch('card', cardId, { answer: 'from B' }, { answer: 'A1' });
    await w.device('C').patch('card', cardId, { answer: 'from C' }, { answer: 'A1' });
    const [conflict] = await w.conflicts();
    return { w, deckId, cardId, conflict };
  }

  it('§6.1 holds one open conflict per item, with `current` and one candidate per other device', async () => {
    const { w, cardId, conflict } = await threeWay();
    expect(await w.conflicts()).toHaveLength(1);
    expect(conflict).toMatchObject({ entity: 'card', entityId: cardId, reason: 'edit_edit', fields: ['answer'] });
    expect(conflict.current).toMatchObject({ deleted: false, data: { answer: 'from A' } });
    expect(conflict.candidates.map((candidate) => [candidate.deviceLabel, candidate.data.answer])).toEqual([['B', 'from B'], ['C', 'from C']]);
  });
  it('§6.1 every copy in a conflict is a complete item', async () => {
    const { conflict, deckId } = await threeWay();
    for (const copy of [conflict.current, ...conflict.candidates]) {
      expect(copy.data).toMatchObject({ deckId, question: 'Q1', citation: null, position: 1 });
    }
    expect(conflict.deckId).toBe(deckId);
  });
  it('§6.1 the live item keeps working while the conflict is open: edits to other fields still merge', async () => {
    const { w, cardId } = await threeWay();
    const result = await w.device('B').patch('card', cardId, { question: 'Q1, clearer' }, { question: 'Q1' });
    expect(result.status).toBe('applied');
    const [conflict] = await w.conflicts();
    expect(conflict.current.data).toMatchObject({ question: 'Q1, clearer', answer: 'from A' });
    // Candidates follow the item on fields they did not diverge on.
    expect(conflict.candidates.map((candidate) => candidate.data.question)).toEqual(['Q1, clearer', 'Q1, clearer']);
    expect(conflict.fields).toEqual(['answer']);
  });
  it('§6.1 the live item can still be studied while the conflict is open', async () => {
    const { w, cardId } = await threeWay();
    expect((await w.device('B').review(cardId, T(5))).status).toBe('applied');
    expect(await w.conflicts()).toHaveLength(1);
  });
  it('§6.1 a later conflicting edit from a device that already has a candidate replaces it; the replaced copy goes to history', async () => {
    const { w, cardId } = await threeWay();
    const result = await w.device('B').patch('card', cardId, { answer: 'from B, again' }, { answer: 'from B' });
    expect(result.status).toBe('conflict');
    const [conflict] = await w.conflicts();
    expect(conflict.candidates.map((candidate) => candidate.data.answer)).toEqual(['from B, again', 'from C']);
    expect(await w.history({ entity: 'card', entityId: cardId })).toMatchObject([{ reason: 'conflict_replaced', deviceLabel: 'B', data: { answer: 'from B' } }]);
  });
  it('§6.1 a conflicting edit from another device adds a candidate', async () => {
    const { w, cardId } = await threeWay();
    await w.device('D').patch('card', cardId, { answer: 'from D' }, { answer: 'A1' });
    expect((await w.conflicts())[0].candidates.map((candidate) => candidate.deviceLabel)).toEqual(['B', 'C', 'D']);
  });
  it('§6.1 when the device whose copy is current edits the conflicted field again, current changes and the candidates stay', async () => {
    const { w, cardId } = await threeWay();
    const result = await w.device('A').patch('card', cardId, { answer: 'from A, again' }, { answer: 'from A' });
    expect(result.status).toBe('applied');
    const [conflict] = await w.conflicts();
    expect(conflict.current).toMatchObject({ deviceLabel: 'A', data: { answer: 'from A, again' } });
    expect(conflict.candidates.map((candidate) => candidate.data.answer)).toEqual(['from B', 'from C']);
  });
  it('§6.1 a candidate that becomes identical to current is dropped', async () => {
    const { w, cardId } = await threeWay();
    await w.device('A').patch('card', cardId, { answer: 'from B' }, { answer: 'from A' });
    expect((await w.conflicts())[0].candidates.map((candidate) => candidate.deviceLabel)).toEqual(['C']);
  });
  it('§6.1 a conflict with no candidates left resolves itself', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').patch('card', cardIds[0], { answer: 'from A' }, { answer: 'A1' });
    await w.device('B').patch('card', cardIds[0], { answer: 'from B' }, { answer: 'A1' });
    expect(await w.conflicts()).toHaveLength(1);
    await w.device('A').patch('card', cardIds[0], { answer: 'from B' }, { answer: 'from A' });
    expect(await w.conflicts()).toEqual([]);
    expect([...w.state().conflicts.values()]).toMatchObject([{ status: 'resolved', resolution: 'auto' }]);
  });
  it('§6.1 a candidate follows changes made outside sync, and is dropped once the item equals it', () => {
    const row = {
      entity: 'card', entityId: 'x', status: 'open',
      current: { deleted: false, data: { question: 'Q', answer: 'old', citation: null } },
      candidates: [{ id: 'c1', deviceId: 'B', deleted: false, data: { question: 'Q', answer: 'mine', citation: null } }],
    };
    expect(normalizeConflict(row, { status: 'live', data: { question: 'Q edited over REST', answer: 'old', citation: null } })).toBe(true);
    expect(row.candidates[0].data).toEqual({ question: 'Q edited over REST', answer: 'mine', citation: null });
    expect(viewConflict(row, { status: 'live', data: { question: 'Q edited over REST', answer: 'mine', citation: null } })).toBeNull();
  });

  describe('§6.3 resolving', () => {
    it('`current` keeps the live item and writes every candidate to history', async () => {
      const { w, cardId, conflict } = await threeWay();
      const result = await w.device('B').resolve(conflict.id, 'current');
      expect(result.status).toBe('applied');
      expect((await w.live('card', cardId)).answer).toBe('from A');
      expect(await w.conflicts()).toEqual([]);
      const history = await w.history({ entity: 'card', entityId: cardId });
      expect(history.map((entry) => [entry.reason, entry.data.answer]).sort()).toEqual([['conflict_unchosen', 'from B'], ['conflict_unchosen', 'from C']]);
    });
    it('a candidate becomes the live item; every other copy, including the old current, goes to history', async () => {
      const { w, cardId, conflict } = await threeWay();
      const result = await w.device('B').resolve(conflict.id, conflict.candidates[1].id);
      expect(result.status).toBe('applied');
      expect(result.record.data.answer).toBe('from C');
      expect((await w.live('card', cardId)).answer).toBe('from C');
      const history = await w.history({ entity: 'card', entityId: cardId });
      expect(history.map((entry) => entry.data.answer).sort()).toEqual(['from A', 'from B']);
      expect(history.every((entry) => entry.reason === 'conflict_unchosen')).toBe(true);
    });
    it('choosing a candidate does not undo edits made to other fields after the conflict opened', async () => {
      const { w, cardId, conflict } = await threeWay();
      await w.device('A').patch('card', cardId, { question: 'Q1, clearer' }, { question: 'Q1' });
      await w.device('B').resolve(conflict.id, conflict.candidates[0].id);
      expect(await w.live('card', cardId)).toMatchObject({ question: 'Q1, clearer', answer: 'from B' });
    });
    it('choosing a "deleted" candidate moves the item to the trash', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      const { conflict } = await w.device('C').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
      await w.device('B').resolve(conflict.id, conflict.candidates[0].id);
      expect(await w.live('card', cardIds[0])).toBeNull();
      expect(await w.trashed('card', cardIds[0])).toMatchObject({ answer: 'A1 (B)' });
      expect(await w.conflicts()).toEqual([]);
    });
    it('choosing the edited copy of a deleted item brings the item back with that edit', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
      const { conflict } = await w.device('C').patch('card', cardIds[0], { answer: 'A1 (C)' }, { answer: 'A1' });
      await w.device('B').resolve(conflict.id, conflict.candidates[0].id);
      expect(await w.live('card', cardIds[0])).toMatchObject({ question: 'Q1', answer: 'A1 (C)' });
    });
    it('`all` on a card keeps current and makes each candidate a new card right after the original', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
      await w.device('A').patch('card', cardIds[0], { answer: 'from A' }, { answer: 'A1' });
      await w.device('B').patch('card', cardIds[0], { answer: 'from B' }, { answer: 'A1' });
      await w.device('C').patch('card', cardIds[0], { answer: 'from C' }, { answer: 'A1' });
      const [conflict] = await w.conflicts();
      const result = await w.device('B').resolve(conflict.id, 'all');
      expect(result.status).toBe('applied');
      const { changes } = await w.pull();
      const cards = changes.filter((change) => change.entity === 'card' && !change.deleted && change.data.deckId === deckId)
        .sort((x, y) => x.data.position - y.data.position);
      expect(cards.map((card) => card.data.answer)).toEqual(['from A', 'from B', 'from C', 'A2']);
      expect(new Set(cards.map((card) => card.id)).size).toBe(4);
      expect(await w.conflicts()).toEqual([]);
    });
    it('`all` on a deck makes a copy named after the device, including the deck\'s cards', async () => {
      const w = makeWorld();
      const { deckId } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
      await w.device('A').patch('deck', deckId, { name: 'Bio (A)' }, { name: 'Biology' });
      const { conflict } = await w.device('Phone').patch('deck', deckId, { name: 'Bio (phone)' }, { name: 'Biology' });
      await w.device('A').resolve(conflict.id, 'all');
      const { changes } = await w.pull();
      const decks = changes.filter((change) => change.entity === 'deck');
      expect(decks.map((deck) => deck.data.name).sort()).toEqual(['Bio (A)', 'Bio (phone) (Phone)']);
      const copy = decks.find((deck) => deck.id !== deckId);
      const copied = changes.filter((change) => change.entity === 'card' && change.data.deckId === copy.id);
      expect(copied.map((card) => card.data.question).sort()).toEqual(['Q1', 'Q2']);
    });
    it('`all` on a quiz makes a copy whose title carries the device label', async () => {
      const w = makeWorld();
      const quizId = await w.seedQuiz();
      await w.device('A').patch('quiz', quizId, { title: 'Cells (A)' }, { title: 'Cells' });
      const { conflict } = await w.device('Tablet').patch('quiz', quizId, { title: 'Cells (T)' }, { title: 'Cells' });
      await w.device('A').resolve(conflict.id, 'all');
      const titles = (await w.pull()).changes.filter((change) => change.entity === 'quiz').map((quiz) => quiz.data.title).sort();
      expect(titles).toEqual(['Cells (A)', 'Cells (T) (Tablet)']);
    });
    it('`all` simply drops a "deleted" candidate', async () => {
      const w = makeWorld();
      const { cardIds } = await w.seedDeck();
      await w.device('B').patch('card', cardIds[0], { answer: 'A1 (B)' }, { answer: 'A1' });
      const { conflict } = await w.device('C').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
      await w.device('B').resolve(conflict.id, 'keep_all');
      expect(await w.live('card', cardIds[0])).toMatchObject({ answer: 'A1 (B)' });
      expect((await w.pull()).changes.filter((change) => change.entity === 'card')).toHaveLength(1);
    });
    it('the first of two different resolutions wins; the second is a no-op and nothing is lost', async () => {
      const { w, cardId, conflict } = await threeWay();
      expect((await w.device('B').resolve(conflict.id, conflict.candidates[0].id)).status).toBe('applied');
      expect((await w.device('C').resolve(conflict.id, conflict.candidates[1].id)).status).toBe('noop');
      expect((await w.live('card', cardId)).answer).toBe('from B');
      const kept = (await w.history({ entity: 'card', entityId: cardId })).map((entry) => entry.data.answer).sort();
      expect(kept).toEqual(['from A', 'from C']);
    });
    it('a resolution naming a copy that has since been replaced is not applied; the conflict comes back for review', async () => {
      const { w, cardId, conflict } = await threeWay();
      const stale = conflict.candidates[0].id;
      await w.device('B').patch('card', cardId, { answer: 'from B, again' }, { answer: 'from B' });
      const result = await w.device('C').resolve(conflict.id, stale);
      expect(result.status).toBe('conflict');
      expect(result.conflict.candidates.map((candidate) => candidate.data.answer)).toEqual(['from B, again', 'from C']);
      expect((await w.live('card', cardId)).answer).toBe('from A');
    });
    it('resolving an unknown conflict is a no-op', async () => {
      const w = makeWorld();
      expect((await w.device('A').resolve(uid(), 'current')).status).toBe('noop');
    });
  });

  describe('§6.4 history', () => {
    it('lists conflict copies and trashed items for a section or for one item', async () => {
      const { w, cardId, conflict, deckId } = await threeWay();
      await w.device('A').resolve(conflict.id, 'current');
      const other = await w.seedDeck([['X', 'Y']]);
      await w.device('A').remove('card', other.cardIds[0], { question: 'X', answer: 'Y', citation: null });
      const section = await w.history({ section: 'flashcards' });
      expect(section.map((entry) => entry.reason).sort()).toEqual(['conflict_unchosen', 'conflict_unchosen', 'deleted']);
      expect(await w.history({ entity: 'card', entityId: cardId })).toHaveLength(2);
      expect(await w.history({ entity: 'deck', entityId: deckId })).toEqual([]);
      expect(await w.history({ section: 'quizzes' })).toEqual([]);
      for (const entry of section) expect(entry).toMatchObject({ id: expect.any(String), entity: 'card', at: expect.any(String), data: expect.any(Object) });
    });
    it('restore brings a conflict copy back as a new item', async () => {
      const { w, cardId, conflict, deckId } = await threeWay();
      await w.device('A').resolve(conflict.id, 'current');
      const [entry] = (await w.history({ entity: 'card', entityId: cardId })).filter((item) => item.data.answer === 'from C');
      const { records } = await w.server.restore(USER, entry.id);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ entity: 'card', deleted: false, data: { deckId, question: 'Q1', answer: 'from C' } });
      expect(records[0].id).not.toBe(cardId);
      expect((await w.live('card', cardId)).answer).toBe('from A');
    });
    it('restore brings a deleted deck back as a new deck with the cards that were deleted with it', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
      await w.device('A').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' }, [cardIds[1]]: { question: 'Q2', answer: 'A2' } } });
      const [entry] = await w.history({ entity: 'deck', entityId: deckId });
      expect(entry).toMatchObject({ reason: 'deleted', deviceLabel: 'A' });
      const { records } = await w.server.restore(USER, entry.id);
      const deck = records.find((record) => record.entity === 'deck');
      expect(deck.data.name).toBe('Biology');
      expect(deck.id).not.toBe(deckId);
      expect(records.filter((record) => record.entity === 'card' && record.data.deckId === deck.id)).toHaveLength(2);
    });
    it('restoring a card whose deck is gone is refused with a clear reason', async () => {
      const w = makeWorld();
      const { deckId, cardIds } = await w.seedDeck();
      await w.device('A').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
      const [entry] = await w.history({ entity: 'card', entityId: cardIds[0] });
      await expect(w.server.restore(USER, entry.id)).rejects.toMatchObject({ status: 409, code: 'PARENT_DELETED' });
    });
  });
});

describe('§11 edge cases', () => {
  it('device clock is wrong: content merging never uses device time', async () => {
    const w = makeWorld();
    const { deckId } = await w.seedDeck();
    await w.device('B').patch('deck', deckId, { name: 'second in real time, "earlier" by its clock' }, { name: 'Biology' }, { at: T(-100000) });
    const result = await w.device('C').patch('deck', deckId, { name: 'far-future clock' }, { name: 'Biology' }, { at: T(100000) });
    expect(result.status).toBe('conflict');
  });
  it('device offline for weeks: its op carries its own base and merges however much else changed', async () => {
    const w = makeWorld();
    const { deckId } = await w.seedDeck();
    for (let i = 0; i < 20; i += 1) await w.device('B').patch('deck', deckId, { category: `c${i + 1}` }, { category: i === 0 ? 'science' : `c${i}` });
    const result = await w.device('C').patch('deck', deckId, { name: 'Renamed long ago' }, { name: 'Biology' });
    expect(result.status).toBe('applied');
    expect(await w.live('deck', deckId)).toMatchObject({ name: 'Renamed long ago', category: 'c20' });
  });
  it('item created offline on two devices: different ids, both exist, no conflict', async () => {
    const w = makeWorld();
    const one = uid();
    const two = uid();
    await w.device('A').put('deck', one, { name: 'Chemistry' });
    await w.device('B').put('deck', two, { name: 'Chemistry' });
    expect(await w.live('deck', one)).not.toBeNull();
    expect(await w.live('deck', two)).not.toBeNull();
    expect(await w.conflicts()).toEqual([]);
  });
  it('card deleted on A, edited on B: conflict on the card when the delete arrives first', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
    const result = await w.device('B').patch('card', cardIds[0], { answer: 'edited' }, { answer: 'A1' });
    expect(result.status).toBe('conflict');
    expect((await w.conflicts())[0]).toMatchObject({ entity: 'card', reason: 'delete_edit' });
  });
  it('card deleted on A, edited on B: conflict on the card when the edit arrives first', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('B').patch('card', cardIds[0], { answer: 'edited' }, { answer: 'A1' });
    const result = await w.device('A').remove('card', cardIds[0], { question: 'Q1', answer: 'A1', citation: null });
    expect(result.status).toBe('conflict');
    expect((await w.conflicts())[0]).toMatchObject({ entity: 'card', reason: 'edit_delete' });
    expect(await w.live('card', cardIds[0])).toMatchObject({ answer: 'edited' });
  });
  it('A and B make the same edit: no-op for the second', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    expect((await w.device('A').patch('card', cardIds[0], { answer: 'same' }, { answer: 'A1' })).status).toBe('applied');
    expect((await w.device('B').patch('card', cardIds[0], { answer: 'same' }, { answer: 'A1' })).status).toBe('noop');
  });
  it('A edits the question, B edits the answer: merged silently', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    await w.device('A').patch('card', cardIds[0], { question: 'new Q' }, { question: 'Q1' });
    await w.device('B').patch('card', cardIds[0], { answer: 'new A' }, { answer: 'A1' });
    expect(await w.live('card', cardIds[0])).toMatchObject({ question: 'new Q', answer: 'new A' });
    expect(await w.conflicts()).toEqual([]);
  });
  it('reorder on A, reorder on B: the last received position wins per card and no card is lost', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2'], ['Q3', 'A3']]);
    const reorder = (device, order) => device.send(order.map((cardId, index) => ({
      opId: uid(), kind: 'patch', entity: 'card', id: cardId, patch: { position: index + 1 }, base: { position: cardIds.indexOf(cardId) + 1 }, at: T(),
    })));
    await reorder(w.device('A'), [cardIds[2], cardIds[0], cardIds[1]]);
    await reorder(w.device('B'), [cardIds[1], cardIds[2], cardIds[0]]);
    const cards = (await w.pull()).changes.filter((change) => change.entity === 'card' && change.data.deckId === deckId);
    expect(cards).toHaveLength(3);
    expect(cards.sort((x, y) => x.data.position - y.data.position).map((card) => card.id)).toEqual([cardIds[1], cardIds[2], cardIds[0]]);
    expect(await w.conflicts()).toEqual([]);
  });
  it('shuffle on A while B adds a card: both apply and the new card keeps the position B gave it', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
    const added = uid();
    await w.device('B').put('card', added, { deckId, question: 'Q3', answer: 'A3', position: 3 });
    await w.device('A').send([
      { opId: uid(), kind: 'patch', entity: 'card', id: cardIds[0], patch: { position: 2 }, base: { position: 1 }, at: T() },
      { opId: uid(), kind: 'patch', entity: 'card', id: cardIds[1], patch: { position: 1 }, base: { position: 2 }, at: T() },
    ]);
    expect((await w.live('card', added)).position).toBe(3);
    expect((await w.live('card', cardIds[0])).position).toBe(2);
    expect((await w.live('card', cardIds[1])).position).toBe(1);
  });
  it('change made outside sync carries no base: a later sync edit that saw the old value conflicts instead of overwriting it', async () => {
    const w = makeWorld();
    const { cardIds } = await w.seedDeck();
    // What the older REST endpoints do: write the row directly.
    const card = w.state().entities.card.get(cardIds[0]);
    card.data.answer = 'written over REST';
    card.version = (w.state().seq += 1);
    const result = await w.device('B').patch('card', cardIds[0], { answer: 'from B' }, { answer: 'A1' });
    expect(result.status).toBe('conflict');
    expect((await w.live('card', cardIds[0])).answer).toBe('written over REST');
  });
});

describe('operation validation', () => {
  const valid = () => ({ opId: uid(), kind: 'put', entity: 'deck', id: uid(), patch: { name: 'x' }, at: T() });

  it('accepts a well-formed operation of every kind', () => {
    expect(validateOp(valid())).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'patch', entity: 'card', id: uid(), patch: { question: 'q' }, base: { question: 'p' } })).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'delete', entity: 'quiz', id: uid(), base: {} })).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'review', id: uid(), quality: 3, at: T(), schedule: { easeFactor: 2.5, interval: 1, repetitions: 1, nextDue: T(5) } })).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'flashcard_session', id: uid(), deckId: uid(), cardIds: [uid()], correctAnswers: 1, startTime: T(), endTime: T(5) })).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'quiz_attempt', id: uid(), quizId: uid(), score: 80, totalQuestions: 5, answers: [], timeSpent: 60 })).toBeNull();
    expect(validateOp({ opId: uid(), kind: 'resolve', conflictId: uid(), choice: 'all' })).toBeNull();
  });
  it.each([
    ['a missing opId', (op) => { delete op.opId; }],
    ['an opId that is not a UUID', (op) => { op.opId = 'nope'; }],
    ['an unknown kind', (op) => { op.kind = 'upsert'; }],
    ['an unknown entity', (op) => { op.entity = 'folder'; }],
    ['an id that is not a UUID', (op) => { op.id = '1'; }],
    ['a put without its required fields', (op) => { op.patch = {}; }],
    ['a field of the wrong type', (op) => { op.patch.name = 42; }],
    ['tags that are not strings', (op) => { op.patch.tags = [1]; }],
    ['a date that is not a date', (op) => { op.at = 'yesterday'; }],
    ['a base that is not an object', (op) => { op.base = 'x'; }],
  ])('rejects %s', (_, mutate) => {
    const op = valid();
    mutate(op);
    expect(validateOp(op)).toMatchObject({ code: 'VALIDATION' });
  });
  it('rejects a quiz difficulty outside easy / medium / hard', () => {
    expect(validateOp({ opId: uid(), kind: 'patch', entity: 'quiz', id: uid(), patch: { difficulty: 'brutal' } })).toMatchObject({ code: 'VALIDATION' });
  });
  it('rejects a malformed question', () => {
    const op = { opId: uid(), kind: 'put', entity: 'quiz', id: uid(), patch: { title: 't', questions: [{ id: 'a', question: 'q', options: ['x'], correctAnswer: 'first' }] } };
    expect(validateOp(op)).toMatchObject({ code: 'VALIDATION' });
  });
  it('rejects a review without a time or with a quality outside 0–5', () => {
    const review = { opId: uid(), kind: 'review', id: uid(), quality: 3, at: T(), schedule: { easeFactor: 2.5, interval: 1, repetitions: 1, nextDue: null } };
    expect(validateOp({ ...review, at: undefined })).toMatchObject({ code: 'VALIDATION' });
    expect(validateOp({ ...review, quality: 6 })).toMatchObject({ code: 'VALIDATION' });
  });
  it('rejects a resolution whose choice is neither current, all nor a candidate id', () => {
    expect(validateOp({ opId: uid(), kind: 'resolve', conflictId: uid(), choice: 'theirs' })).toMatchObject({ code: 'VALIDATION' });
  });
});

describe('regressions found by the simulator and the integration tests', () => {
  it('a tags-only edit of a deleted item is reported as merged, because the deleted copy did change', async () => {
    const w = makeWorld();
    const quizId = await w.seedQuiz();
    const quiz = await w.live('quiz', quizId);
    await w.device('B').remove('quiz', quizId, { title: quiz.title, description: quiz.description, category: quiz.category, difficulty: quiz.difficulty, questions: quiz.questions });
    const result = await w.device('C').patch('quiz', quizId, { tags: ['kept'] }, { tags: [] });
    expect(result.status).toBe('merged');
    expect((await w.trashed('quiz', quizId)).tags).toEqual(['kept']);
    // Bringing the quiz back brings the tag with it.
    await w.device('B').put('quiz', quizId, { title: quiz.title, description: quiz.description, difficulty: quiz.difficulty, questions: quiz.questions });
    expect((await w.live('quiz', quizId)).tags).toEqual(['kept']);
  });

  it('a card added to a deck that comes back from the trash goes after the cards that came back with it', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck([['Q1', 'A1'], ['Q2', 'A2']]);
    await w.device('A').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' }, [cardIds[1]]: { question: 'Q2', answer: 'A2' } } });
    const added = uid();
    await w.device('B').put('card', added, { deckId, question: 'Q3', answer: 'A3' });
    expect((await w.live('card', added)).position).toBe(3);
  });

  it('a delete is only applied to what the deleting device saw: a card it never saw keeps the deck alive', async () => {
    const w = makeWorld();
    const { deckId, cardIds } = await w.seedDeck();
    const unseen = uid();
    await w.device('B').put('card', unseen, { deckId, question: 'Unseen', answer: 'Card' });
    const result = await w.device('C').remove('deck', deckId, { name: 'Biology', category: 'science', cards: { [cardIds[0]]: { question: 'Q1', answer: 'A1' } } });
    expect(result.status).toBe('conflict');
    expect(await w.live('card', unseen)).toMatchObject({ question: 'Unseen' });
  });
});
