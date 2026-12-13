import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QuizTakePage } from './QuizTakePage';
import { calls, fake } from '@/components/quiz/__tests__/fakeSync';
import { resetRecordedAttempts, type AttemptDraft } from '@/components/quiz/quizAttempt';

vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
const celebration = { showConfetti: vi.fn(), showLevelUp: vi.fn(), showAchievement: vi.fn() };
vi.mock('@/contexts/CelebrationContext', () => ({ useCelebration: () => celebration }));
vi.mock('@/utils/celebrationCheck', () => ({ checkCelebrations: vi.fn().mockResolvedValue(undefined) }));

const QUIZ_ID = 'quiz-take-1';
const DRAFT_KEY = `quiz-take:${QUIZ_ID}`;

function renderTake(options: { strict?: boolean } = {}) {
  const tree = (
    <MemoryRouter initialEntries={[`/quiz/${QUIZ_ID}/take`]}>
      <Routes>
        <Route path="/quiz/:id/take" element={<QuizTakePage />} />
        <Route path="/quizzes" element={<div data-testid="quizzes-route" />} />
        <Route path="/quiz/:id/edit" element={<div data-testid="edit-route" />} />
      </Routes>
    </MemoryRouter>
  );
  return render(options.strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
}

const draft = () => fake.draft<AttemptDraft>(DRAFT_KEY);
const option = (index: number) => screen.getAllByTestId('quiz-option')[index];
const currentQuestion = () => screen.getByTestId('quiz-question').getAttribute('data-question-id');
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));

/** Pick an option, submit it, and go on (Next, or Finish on the last question). */
function answer(index: number, then: 'quiz-next' | 'quiz-finish' | null = 'quiz-next') {
  fireEvent.click(option(index));
  click('quiz-submit');
  if (then) click(then);
}

/** Let timers scheduled with setTimeout(…, 0) and pending promises run. */
const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

describe('QuizTakePage', () => {
  beforeEach(() => {
    fake.reset();
    resetRecordedAttempts();
    vi.clearAllMocks();
    fake.seed({ id: QUIZ_ID, title: 'Arithmetic' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing until the saved attempt has been read', () => {
    fake.setDraftsReady(false);
    renderTake();
    expect(screen.getByTestId('quiz-take-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-question')).not.toBeInTheDocument();
    expect(draft()).toBeUndefined();
    act(() => fake.setDraftsReady(true));
    expect(screen.getByTestId('quiz-question')).toBeInTheDocument();
  });

  it('does not flash "Quiz not found" before local data has loaded', () => {
    fake.setLoaded(false);
    renderTake();
    expect(screen.queryByTestId('quiz-not-found')).not.toBeInTheDocument();
    expect(screen.getByTestId('quiz-take-loading')).toBeInTheDocument();
    act(() => fake.setLoaded(true));
    expect(screen.getByTestId('quiz-question')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-not-found')).not.toBeInTheDocument();
  });

  it('says "Quiz not found" once local data is loaded and the quiz is not there', () => {
    fake.remoteRemove(QUIZ_ID);
    renderTake();
    expect(screen.getByTestId('quiz-not-found')).toHaveTextContent('Quiz not found');
  });

  it('shows the first question with its options and progress', () => {
    renderTake();
    const question = screen.getByTestId('quiz-question');
    expect(question).toHaveAttribute('data-question-id', `${QUIZ_ID}-q1`);
    expect(question).toHaveAttribute('data-index', '0');
    expect(question).toHaveTextContent('What is 1 + 1?');
    expect(screen.getAllByTestId('quiz-option')).toHaveLength(4);
    expect(option(2)).toHaveAttribute('data-index', '2');
    expect(option(2)).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 3');
    expect(screen.getByTestId('quiz-submit')).toBeDisabled();
    expect(screen.getByTestId('quiz-dots')).toHaveClass('flex-wrap');
  });

  it('keeps every piece of progress in the draft', () => {
    renderTake();
    fireEvent.click(option(1));
    expect(option(1)).toHaveAttribute('aria-pressed', 'true');
    expect(draft()).toMatchObject({ status: 'in_progress', index: 0, selection: 1, showFeedback: false, answers: {} });
    click('quiz-submit');
    expect(draft()).toMatchObject({ index: 0, selection: 1, showFeedback: true, answers: { [`${QUIZ_ID}-q1`]: 1 } });
    expect(screen.getByTestId('quiz-explanation')).toHaveTextContent('One and one is two.');
    expect(option(0)).toBeDisabled();
    click('quiz-next');
    expect(draft()).toMatchObject({ index: 1, selection: null, showFeedback: false });
    expect(typeof draft()?.startedAt).toBe('string');
    expect(draft()?.order).toEqual([`${QUIZ_ID}-q1`, `${QUIZ_ID}-q2`, `${QUIZ_ID}-q3`]);
  });

  it('resumes at the same question with the same selections after leaving and returning', () => {
    const first = renderTake();
    answer(1);
    fireEvent.click(option(3)); // picked on question 2, not submitted
    first.unmount();

    renderTake();
    expect(currentQuestion()).toBe(`${QUIZ_ID}-q2`);
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 2 of 3');
    expect(option(3)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('quiz-submit')).toBeEnabled();
    // The answered question still shows its feedback.
    click('quiz-previous');
    expect(option(1)).toHaveAttribute('aria-pressed', 'true');
    expect(option(1)).toHaveAttribute('data-state', 'correct');
    expect(screen.getByTestId('quiz-next')).toBeInTheDocument();
  });

  it('resumes while feedback for the current question is showing', () => {
    const first = renderTake();
    answer(0, null);
    expect(option(0)).toHaveAttribute('data-state', 'incorrect');
    first.unmount();
    renderTake();
    expect(currentQuestion()).toBe(`${QUIZ_ID}-q1`);
    expect(option(0)).toHaveAttribute('data-state', 'incorrect');
    expect(option(1)).toHaveAttribute('data-state', 'correct');
    expect(screen.getByTestId('quiz-next')).toBeInTheDocument();
  });

  it('counts time only while the quiz is open, continuing from the saved value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T10:00:00.000Z'));
    const first = renderTake();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByTestId('quiz-timer')).toHaveTextContent('0:03');
    first.unmount();
    const savedMs = draft()?.elapsedMs ?? 0;
    expect(savedMs).toBeGreaterThanOrEqual(3000);
    expect(savedMs).toBeLessThan(4000);

    // Ten minutes with the tab closed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(draft()?.elapsedMs).toBe(savedMs);

    renderTake();
    expect(screen.getByTestId('quiz-timer')).toHaveTextContent('0:03');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByTestId('quiz-timer')).toHaveTextContent('0:05');
  });

  it('does not count time while the tab is hidden', async () => {
    vi.useFakeTimers();
    renderTake();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      visibility.mockReturnValue('hidden');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      visibility.mockReturnValue('visible');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(screen.getByTestId('quiz-timer')).toHaveTextContent('0:03');
    } finally {
      visibility.mockRestore();
    }
  });

  it('keeps a resume item while in progress and clears it when finished', async () => {
    renderTake();
    expect(fake.resumeItems()).toEqual([
      expect.objectContaining({ kind: 'quiz', id: QUIZ_ID, title: 'Arithmetic', detail: 'Question 1 of 3', href: `/quiz/${QUIZ_ID}/take` }),
    ]);
    answer(1);
    expect(fake.resumeItems()[0]).toMatchObject({ detail: 'Question 2 of 3' });
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    expect(fake.resumeItems()).toEqual([]);
  });

  it('records the attempt exactly once and shows the results', async () => {
    renderTake();
    answer(1); // right
    answer(0); // wrong
    expect(screen.queryByTestId('quiz-finish')).not.toBeInTheDocument();
    answer(0, 'quiz-finish'); // right
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());

    expect(calls.recordAttempt).toHaveLength(1);
    expect(calls.recordAttempt[0]).toMatchObject({
      quizId: QUIZ_ID,
      score: 67,
      totalQuestions: 3,
      answers: [
        { questionId: `${QUIZ_ID}-q1`, selectedOption: 1, isCorrect: true },
        { questionId: `${QUIZ_ID}-q2`, selectedOption: 0, isCorrect: false },
        { questionId: `${QUIZ_ID}-q3`, selectedOption: 0, isCorrect: true },
      ],
    });
    expect(typeof calls.recordAttempt[0].timeSpent).toBe('number');
    expect(Date.parse(calls.recordAttempt[0].endTime)).not.toBeNaN();
    expect(screen.getByTestId('quiz-results-correct')).toHaveTextContent('2/3');
    expect(screen.getByTestId('quiz-results-score')).toHaveTextContent('67%');
    expect(screen.getAllByTestId('quiz-result-row').map((row) => row.getAttribute('data-correct'))).toEqual(['true', 'false', 'true']);
    // The "recorded" flag is stored with the attempt.
    expect(draft()).toMatchObject({ status: 'finished', recorded: true });
    // Re-renders (sync updating the quiz's stats) do not record again.
    act(() => fake.remoteChange(QUIZ_ID, (quiz) => ({ ...quiz, stats: { ...quiz.stats, attempts: 5 } })));
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
  });

  it('records once under StrictMode', async () => {
    renderTake({ strict: true });
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
    expect(screen.getByTestId('quiz-results-score')).toHaveTextContent('100%');
    expect(celebration.showConfetti).toHaveBeenCalledTimes(1);
  });

  it('shows the same results after a reload of the results screen without recording again', async () => {
    const first = renderTake();
    answer(1);
    answer(1);
    answer(1, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    const stored = draft();
    expect(stored).toMatchObject({ status: 'finished', recorded: true });

    // A reload: the page goes away without its cleanup deciding anything, and
    // the in-memory guard is gone. Only the draft is left.
    first.unmount();
    await flush();
    fake.setDraft(DRAFT_KEY, JSON.parse(JSON.stringify(stored)));
    resetRecordedAttempts();

    renderTake();
    expect(screen.getByTestId('quiz-results')).toBeInTheDocument();
    expect(screen.getByTestId('quiz-results-score')).toHaveTextContent('67%');
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
    // Old results shown again are not celebrated again.
    expect(celebration.showConfetti).not.toHaveBeenCalled();
  });

  it('does not record twice when the page died after the attempt was stored but before the flag was', async () => {
    const first = renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    const stored = draft();
    first.unmount();
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
    expect(fake.quiz(QUIZ_ID)?.stats.attempts).toBe(1);

    // What a crash at the worst moment leaves behind: the attempt is in the
    // local store, the draft still says "not recorded", nothing in memory.
    fake.setDraft(DRAFT_KEY, { ...JSON.parse(JSON.stringify(stored)), recorded: false });
    resetRecordedAttempts();
    renderTake();
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
    expect(fake.quiz(QUIZ_ID)?.stats.attempts).toBe(1);
    expect(draft()).toMatchObject({ recorded: true });
  });

  it('records on the next visit when the page died before the attempt was stored', async () => {
    const finished: AttemptDraft = {
      v: 1,
      attemptId: 'attempt-before-crash',
      quizId: QUIZ_ID,
      status: 'finished',
      order: [`${QUIZ_ID}-q1`, `${QUIZ_ID}-q2`, `${QUIZ_ID}-q3`],
      index: 2,
      answers: { [`${QUIZ_ID}-q1`]: 1, [`${QUIZ_ID}-q2`]: 1, [`${QUIZ_ID}-q3`]: 0 },
      selection: 0,
      showFeedback: true,
      startedAt: '2026-03-01T10:00:00.000Z',
      elapsedMs: 42_000,
      result: {
        score: 100,
        correct: 3,
        total: 3,
        answers: [
          { questionId: `${QUIZ_ID}-q1`, selectedOption: 1, isCorrect: true },
          { questionId: `${QUIZ_ID}-q2`, selectedOption: 1, isCorrect: true },
          { questionId: `${QUIZ_ID}-q3`, selectedOption: 0, isCorrect: true },
        ],
        timeSpent: 42,
        startTime: '2026-03-01T10:00:00.000Z',
        endTime: '2026-03-01T10:00:42.000Z',
      },
      recorded: false,
    };
    fake.setDraft(DRAFT_KEY, finished);
    renderTake({ strict: true });
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    await flush();
    expect(calls.recordAttempt).toHaveLength(1);
    expect(calls.recordAttempt[0]).toMatchObject({ score: 100, timeSpent: 42, endTime: '2026-03-01T10:00:42.000Z' });
    expect(draft()).toMatchObject({ recorded: true });
  });

  it('shows "Saving your result…" rather than results until the attempt is stored', async () => {
    const release = fake.holdWrites();
    renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await flush();
    expect(screen.getByTestId('quiz-finishing')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-results')).not.toBeInTheDocument();
    expect(draft()).toMatchObject({ status: 'finished', recorded: false });
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    expect(calls.recordAttempt).toHaveLength(1);
  });

  it('finishing offline shows the results, never a failure', async () => {
    fake.setOnline(false);
    renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    expect(screen.queryByText(/failed/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('quiz-results-unsaved')).not.toBeInTheDocument();
    expect(calls.recordAttempt).toHaveLength(1);
  });

  it('still shows the results when the device cannot store them, and lets the student retry', async () => {
    fake.failWrites(new Error('QuotaExceededError'));
    renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    expect(screen.getByTestId('quiz-results-unsaved')).toBeInTheDocument();
    expect(screen.getByTestId('quiz-results-score')).toHaveTextContent('100%');
    fake.failWrites(null);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('quiz-results-unsaved')).not.toBeInTheDocument());
    expect(draft()).toMatchObject({ recorded: true });
    expect(fake.quiz(QUIZ_ID)?.stats.attempts).toBe(1);
  });

  it('Retake starts a new attempt with a new id and records it separately', async () => {
    renderTake();
    answer(0);
    answer(0);
    answer(1, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    const firstId = draft()?.attemptId;

    click('quiz-retake');
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 3');
    expect(draft()).toMatchObject({ status: 'in_progress', index: 0, answers: {}, elapsedMs: 0, recorded: false });
    expect(draft()?.attemptId).not.toBe(firstId);
    expect(option(0)).toHaveAttribute('aria-pressed', 'false');

    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results-score')).toHaveTextContent('100%'));
    expect(calls.recordAttempt.map((attempt) => attempt.score)).toEqual([0, 100]);
  });

  it('leaving the results ends the attempt: the next visit starts fresh', async () => {
    const first = renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    first.unmount();
    await flush();
    expect(draft()).toBeUndefined();
    renderTake();
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 3');
    expect(calls.recordAttempt).toHaveLength(1);
  });

  it('"Back to Quizzes" on the results clears the attempt', async () => {
    renderTake();
    answer(1);
    answer(1);
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    click('quiz-results-back');
    expect(screen.getByTestId('quizzes-route')).toBeInTheDocument();
    await flush();
    expect(draft()).toBeUndefined();
  });

  it('leaving mid-quiz keeps the attempt', async () => {
    renderTake();
    answer(1);
    click('quiz-exit');
    expect(screen.getByTestId('quizzes-route')).toBeInTheDocument();
    await flush();
    expect(draft()).toMatchObject({ status: 'in_progress', index: 1 });
    expect(fake.resumeItems()).toHaveLength(1);
  });

  it('survives the quiz being edited on another device mid-attempt', async () => {
    renderTake();
    answer(1); // q1 answered, now on q2
    fireEvent.click(option(1));
    act(() =>
      fake.remoteChange(QUIZ_ID, (quiz) => ({
        ...quiz,
        questions: [
          // q1 removed, q3 moved first, a new question added at the front.
          { id: 'added', question: 'What is 5 + 5?', options: ['10', '11'], correctAnswer: 0 },
          quiz.questions[2],
          quiz.questions[1],
        ],
      })),
    );
    // Still on q2 with the pick intact; q1 and its answer are gone; the new question waits at the end.
    expect(currentQuestion()).toBe(`${QUIZ_ID}-q2`);
    expect(option(1)).toHaveAttribute('aria-pressed', 'true');
    expect(draft()).toMatchObject({ order: [`${QUIZ_ID}-q2`, `${QUIZ_ID}-q3`, 'added'], answers: {}, index: 0 });
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 3');

    click('quiz-submit');
    click('quiz-next');
    answer(0);
    expect(currentQuestion()).toBe('added');
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toBeInTheDocument());
    expect(calls.recordAttempt[0]).toMatchObject({
      totalQuestions: 3,
      score: 100,
      answers: [
        { questionId: `${QUIZ_ID}-q2`, selectedOption: 1, isCorrect: true },
        { questionId: `${QUIZ_ID}-q3`, selectedOption: 0, isCorrect: true },
        { questionId: 'added', selectedOption: 0, isCorrect: true },
      ],
    });
  });

  it('moves on when the question being answered is deleted elsewhere', () => {
    renderTake();
    fireEvent.click(option(2));
    act(() => fake.remoteChange(QUIZ_ID, (quiz) => ({ ...quiz, questions: quiz.questions.slice(1) })));
    expect(currentQuestion()).toBe(`${QUIZ_ID}-q2`);
    expect(screen.getAllByTestId('quiz-option').every((button) => button.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 2');
  });

  it('refuses to start a quiz that has an incomplete question and points to the editor', () => {
    fake.remoteChange(QUIZ_ID, (quiz) => ({
      ...quiz,
      questions: [...quiz.questions, { id: 'unfinished', question: 'Half-written', options: ['only one', ''], correctAnswer: 0 }],
    }));
    renderTake();
    expect(screen.getByTestId('quiz-not-startable')).toHaveTextContent(/Question 4 is incomplete/);
    expect(screen.queryByTestId('quiz-question')).not.toBeInTheDocument();
    expect(draft()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: /Edit quiz/ }));
    expect(screen.getByTestId('edit-route')).toBeInTheDocument();
  });

  it('wraps the dots row for a long quiz', () => {
    fake.remoteChange(QUIZ_ID, (quiz) => ({
      ...quiz,
      questions: Array.from({ length: 80 }, (_, i) => ({ id: `long-${i}`, question: `Question ${i}`, options: ['a', 'b'], correctAnswer: 0 })),
    }));
    renderTake();
    const dots = screen.getByTestId('quiz-dots');
    expect(dots.children).toHaveLength(80);
    expect(dots).toHaveClass('flex-wrap', 'min-w-0');
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 1 of 80');
  });
});
