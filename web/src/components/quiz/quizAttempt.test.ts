import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizQuestion } from '@/sync/contract';
import {
  finishAttempt,
  formatDuration,
  goNext,
  goPrevious,
  isAttemptDraft,
  isLastQuestion,
  newAttempt,
  reconcileAttempt,
  recordOnce,
  resetRecordedAttempts,
  scoreAttempt,
  selectOption,
  submitAnswer,
  toAttemptInput,
  type AttemptDraft,
} from './quizAttempt';

const question = (id: string, correctAnswer = 0, options = ['a', 'b', 'c', 'd']): QuizQuestion => ({ id, question: `Question ${id}`, options, correctAnswer });
const quiz = (questions: QuizQuestion[] = [question('q1', 0), question('q2', 1), question('q3', 2)]) => ({ id: 'quiz-1', questions });
const start = (questions?: QuizQuestion[]) => newAttempt(quiz(questions), 'attempt-1', new Date('2026-03-01T10:00:00.000Z'));

/** Pick, submit and move on, like a student would. */
const answer = (draft: AttemptDraft, option: number) => goNext(submitAnswer(selectOption(draft, option)));

describe('newAttempt', () => {
  it('starts at the first question with nothing answered', () => {
    const draft = start();
    expect(draft).toMatchObject({
      attemptId: 'attempt-1',
      quizId: 'quiz-1',
      status: 'in_progress',
      order: ['q1', 'q2', 'q3'],
      index: 0,
      answers: {},
      selection: null,
      showFeedback: false,
      startedAt: '2026-03-01T10:00:00.000Z',
      elapsedMs: 0,
      result: null,
      recorded: false,
    });
    expect(isAttemptDraft(draft, 'quiz-1')).toBe(true);
    expect(isAttemptDraft(draft, 'another-quiz')).toBe(false);
    expect(isAttemptDraft(JSON.parse(JSON.stringify(draft)), 'quiz-1')).toBe(true);
    expect(isAttemptDraft(null, 'quiz-1')).toBe(false);
    expect(isAttemptDraft({ ...draft, v: 0 }, 'quiz-1')).toBe(false);
    expect(isAttemptDraft({ ...draft, status: 'finished', result: null }, 'quiz-1')).toBe(false);
  });
});

describe('answering', () => {
  it('keeps a selection until it is submitted, then shows feedback and locks it', () => {
    let draft = start();
    draft = selectOption(draft, 2);
    expect(draft).toMatchObject({ selection: 2, showFeedback: false, answers: {} });
    draft = selectOption(draft, 3);
    expect(draft.selection).toBe(3);
    draft = submitAnswer(draft);
    expect(draft).toMatchObject({ selection: 3, showFeedback: true, answers: { q1: 3 } });
    // Locked: neither a new pick nor a second submit changes anything.
    expect(selectOption(draft, 0)).toBe(draft);
    expect(submitAnswer(draft)).toBe(draft);
  });

  it('does not submit without a selection', () => {
    const draft = start();
    expect(submitAnswer(draft)).toBe(draft);
  });

  it('moves between questions restoring each one’s answer and feedback', () => {
    let draft = answer(start(), 0);
    expect(draft).toMatchObject({ index: 1, selection: null, showFeedback: false });
    draft = selectOption(draft, 1);
    draft = goPrevious(draft);
    expect(draft).toMatchObject({ index: 0, selection: 0, showFeedback: true });
    draft = goNext(draft);
    // The unsubmitted pick on question 2 was not an answer.
    expect(draft).toMatchObject({ index: 1, selection: null, showFeedback: false });
    expect(goPrevious(goPrevious(draft)).index).toBe(0);
  });

  it('does not move past either end', () => {
    const draft = start();
    expect(goPrevious(draft)).toBe(draft);
    const atEnd = answer(answer(draft, 0), 0);
    expect(atEnd.index).toBe(2);
    expect(isLastQuestion(atEnd)).toBe(true);
    expect(goNext(atEnd)).toBe(atEnd);
  });
});

describe('finishing', () => {
  it('scores by question id and freezes the result', () => {
    let draft = start();
    draft = answer(draft, 0); // right
    draft = answer(draft, 0); // wrong (correct is 1)
    draft = submitAnswer(selectOption(draft, 2)); // right
    draft = { ...draft, elapsedMs: 65_400 };
    const finished = finishAttempt(draft, quiz().questions, new Date('2026-03-01T10:05:00.000Z'));
    expect(finished.status).toBe('finished');
    expect(finished.recorded).toBe(false);
    expect(finished.result).toEqual({
      score: 67,
      correct: 2,
      total: 3,
      answers: [
        { questionId: 'q1', selectedOption: 0, isCorrect: true },
        { questionId: 'q2', selectedOption: 0, isCorrect: false },
        { questionId: 'q3', selectedOption: 2, isCorrect: true },
      ],
      timeSpent: 65,
      startTime: '2026-03-01T10:00:00.000Z',
      endTime: '2026-03-01T10:05:00.000Z',
    });
    expect(finishAttempt(finished, quiz().questions)).toBe(finished);
    expect(toAttemptInput(finished)).toEqual({
      id: 'attempt-1',
      quizId: 'quiz-1',
      score: 67,
      totalQuestions: 3,
      answers: finished.result?.answers,
      timeSpent: 65,
      startTime: '2026-03-01T10:00:00.000Z',
      endTime: '2026-03-01T10:05:00.000Z',
    });
    expect(toAttemptInput(draft)).toBeNull();
  });

  it('counts an unanswered question as wrong', () => {
    const draft = submitAnswer(selectOption(start(), 0));
    const result = scoreAttempt(draft, quiz().questions);
    expect(result).toMatchObject({ correct: 1, total: 3, score: 33 });
    expect(result.answers[1]).toEqual({ questionId: 'q2', selectedOption: -1, isCorrect: false });
  });

  it('scores a quiz that lost all its questions as zero rather than NaN', () => {
    expect(scoreAttempt(start(), []).score).toBe(0);
  });
});

describe('reconcileAttempt (quiz edited elsewhere mid-attempt)', () => {
  it('returns the same object when the quiz did not change', () => {
    const draft = selectOption(answer(start(), 0), 1);
    expect(reconcileAttempt(draft, quiz())).toBe(draft);
  });

  it('ignores a reorder of the quiz: the attempt keeps its own order and answers', () => {
    const draft = answer(start(), 0);
    const reordered = quiz([question('q3', 2), question('q1', 0), question('q2', 1)]);
    expect(reconcileAttempt(draft, reordered)).toBe(draft);
  });

  it('appends new questions to the end of the queue', () => {
    const draft = answer(start(), 0);
    const next = reconcileAttempt(draft, quiz([question('new', 0), ...quiz().questions]));
    expect(next.order).toEqual(['q1', 'q2', 'q3', 'new']);
    expect(next).toMatchObject({ index: 1, answers: { q1: 0 } });
  });

  it('drops a question that vanished, with its answer, and stays on the current question', () => {
    let draft = answer(answer(start(), 0), 1);
    draft = selectOption(draft, 2);
    expect(draft.index).toBe(2);
    const next = reconcileAttempt(draft, quiz([question('q2', 1), question('q3', 2)]));
    expect(next.order).toEqual(['q2', 'q3']);
    expect(next.answers).toEqual({ q2: 1 });
    // Still on q3, with the pick that was not submitted yet.
    expect(next.order[next.index]).toBe('q3');
    expect(next.selection).toBe(2);
  });

  it('moves to the question that takes the place of a vanished current one', () => {
    let draft = answer(start(), 0);
    draft = selectOption(draft, 3);
    const next = reconcileAttempt(draft, quiz([question('q1', 0), question('q3', 2)]));
    expect(next.order).toEqual(['q1', 'q3']);
    expect(next.order[next.index]).toBe('q3');
    expect(next).toMatchObject({ selection: null, showFeedback: false });
  });

  it('falls back to the last question when the current one was the last and vanished', () => {
    const draft = answer(answer(start(), 0), 1);
    const next = reconcileAttempt(draft, quiz([question('q1', 0), question('q2', 1)]));
    expect(next.order[next.index]).toBe('q2');
    expect(next).toMatchObject({ selection: 1, showFeedback: true });
  });

  it('discards an answer or a pick that points at an option that no longer exists', () => {
    let draft = submitAnswer(selectOption(start(), 3));
    draft = goNext(draft);
    draft = selectOption(draft, 3);
    const shrunk = quiz([question('q1', 0, ['a', 'b']), question('q2', 1, ['a', 'b']), question('q3', 2)]);
    const next = reconcileAttempt(draft, shrunk);
    expect(next.answers).toEqual({});
    expect(next.selection).toBeNull();
  });

  it('handles a quiz left with no questions', () => {
    const next = reconcileAttempt(answer(start(), 0), quiz([]));
    expect(next).toMatchObject({ order: [], index: 0, answers: {}, selection: null, showFeedback: false });
  });

  it('leaves a finished attempt alone', () => {
    const finished = finishAttempt(answer(start(), 0), quiz().questions);
    expect(reconcileAttempt(finished, quiz([]))).toBe(finished);
  });
});

describe('recordOnce', () => {
  beforeEach(() => resetRecordedAttempts());

  it('runs the recorder once per attempt however often it is asked', async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    await Promise.all([recordOnce('a', record), recordOnce('a', record), recordOnce('a', record)]);
    await recordOnce('a', record);
    expect(record).toHaveBeenCalledTimes(1);
    await recordOnce('b', record);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('lets a failed recording be tried again', async () => {
    const record = vi.fn().mockRejectedValueOnce(new Error('full')).mockResolvedValue(undefined);
    await expect(recordOnce('a', record)).rejects.toThrow('full');
    await recordOnce('a', record);
    expect(record).toHaveBeenCalledTimes(2);
  });
});

describe('formatDuration', () => {
  it('formats seconds as m:ss', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(9.9)).toBe('0:09');
    expect(formatDuration(75)).toBe('1:15');
    expect(formatDuration(-5)).toBe('0:00');
  });
});
