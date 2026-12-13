import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle, ChevronLeft, ChevronRight, Clock, Loader2, Pencil, X, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { cn } from '@/lib/utils';
import { DIFFICULTY_CONFIG } from '@/types/quiz.types';
import { useCelebration } from '@/contexts/CelebrationContext';
import { checkCelebrations } from '@/utils/celebrationCheck';
import { newId } from '@/components/quiz/newId';
import { startBlocker } from '@/components/quiz/quizEditor';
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
  selectOption,
  submitAnswer,
  toAttemptInput,
  type AttemptDraft,
} from '@/components/quiz/quizAttempt';
import { clearResumeItem, setResumeItem, sync, useDraft, useQuiz } from '@/sync';

/** A gap between ticks longer than this means the page was asleep, not being used. */
const MAX_TICK_MS = 5000;

// How many take screens are mounted per quiz. StrictMode unmounts and
// remounts once on entry; the count lets cleanup tell that apart from leaving.
const mountedScreens = new Map<string, number>();

const Placeholder: React.FC = () => <div data-testid="quiz-take-loading" aria-busy="true" className="mx-auto min-h-[50vh] w-full max-w-4xl" />;

const QuizTakeScreen: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const celebration = useCelebration();
  const { data: quiz, loading } = useQuiz(id);
  const draftKey = `quiz-take:${id}`;
  const { value: stored, setValue, clear, ready } = useDraft<AttemptDraft | null>(draftKey, null);
  const draft = isAttemptDraft(stored, id) ? stored : null;

  // Fixed for the life of this screen, so starting twice (StrictMode) is the same attempt.
  const [firstAttemptId] = useState(newId);
  const [recordFailed, setRecordFailed] = useState(false);
  const finishedHereRef = useRef(false);
  const celebratedRef = useRef<string | null>(null);
  const mountedRef = useRef(false);

  const blocker = useMemo(() => (quiz ? startBlocker(quiz) : null), [quiz]);
  const status = draft?.status ?? null;
  const inProgress = status === 'in_progress' && !blocker;

  // Start a new attempt, or bring a restored one in line with the quiz as it is now.
  useEffect(() => {
    if (!ready || !quiz) return;
    if (!draft) {
      if (blocker) return;
      setValue((current) => (isAttemptDraft(current, id) ? current : newAttempt(quiz, firstAttemptId)));
      return;
    }
    if (reconcileAttempt(draft, quiz) !== draft) {
      setValue((current) => (isAttemptDraft(current, id) ? reconcileAttempt(current, quiz) : current));
    }
  }, [ready, quiz, draft, blocker, id, firstAttemptId, setValue]);

  // Time counts only while the quiz is open and visible. The running total
  // lives in the draft, so coming back continues from where it stopped.
  useEffect(() => {
    if (!inProgress) return;
    let last = Date.now();
    const add = () => {
      const now = Date.now();
      const delta = Math.min(Math.max(now - last, 0), MAX_TICK_MS);
      last = now;
      if (delta === 0) return;
      setValue((current) => (isAttemptDraft(current, id) && current.status === 'in_progress' ? { ...current, elapsedMs: current.elapsedMs + delta } : current));
    };
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') last = Date.now();
      else add();
    }, 1000);
    const onVisibility = () => {
      // Count up to the moment the tab was hidden; start again from the moment it is back.
      if (document.visibilityState === 'hidden') add();
      else last = Date.now();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      if (document.visibilityState !== 'hidden') add();
    };
  }, [inProgress, id, setValue]);

  // "Continue where you left off" on the dashboard.
  const title = quiz?.title ?? '';
  const questionNumber = draft ? Math.min(draft.index + 1, Math.max(draft.order.length, 1)) : 0;
  const questionTotal = draft?.order.length ?? 0;
  useEffect(() => {
    if (!status) return;
    if (status === 'in_progress') {
      setResumeItem({
        kind: 'quiz',
        id,
        title: title || 'Untitled quiz',
        detail: `Question ${questionNumber} of ${questionTotal}`,
        href: `/quiz/${id}/take`,
        updatedAt: Date.now(),
      });
    } else {
      clearResumeItem('quiz', id);
    }
  }, [status, id, title, questionNumber, questionTotal]);

  // Record the finished attempt exactly once. The "recorded" flag is made
  // durable before results are shown, so reloading the results screen does
  // not record it again.
  const attemptId = draft?.attemptId;
  const needsRecording = status === 'finished' && draft !== null && !draft.recorded;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastAttemptRef = useRef<string | null>(null);
  lastAttemptRef.current = quiz?.stats.lastAttempt ?? null;
  const [recordTry, setRecordTry] = useState(0);
  useEffect(() => {
    const finished = draftRef.current;
    if (!needsRecording || !finished || !attemptId) return;
    const input = toAttemptInput(finished);
    if (!input) return;
    setRecordFailed(false);
    // The page can die after the attempt was stored but before the flag was.
    // The quiz's own "last attempt" time then already is this attempt's end
    // time, and recording it again would count it twice.
    const lastAttempt = lastAttemptRef.current;
    const alreadyStored = lastAttempt !== null && Date.parse(lastAttempt) === Date.parse(input.endTime);
    recordOnce(attemptId, () => (alreadyStored ? Promise.resolve() : sync.quizzes.recordAttempt(input))).then(
      async () => {
        // Written directly as well as through the hook: the flag has to be
        // stored even if the student has already left this screen.
        await sync.drafts.set(draftKey, { ...finished, recorded: true }).catch(() => {});
        if (!mountedRef.current) return;
        setValue((current) => (isAttemptDraft(current, id) && current.attemptId === attemptId ? { ...current, recorded: true } : current));
      },
      () => {
        if (mountedRef.current) setRecordFailed(true);
      },
    );
  }, [needsRecording, attemptId, draftKey, id, setValue, recordTry]);

  const showResults = status === 'finished' && draft !== null && (draft.recorded || recordFailed);

  // Confetti and level-up checks, once, and only for an attempt finished in
  // this visit (not when a reload shows old results again).
  useEffect(() => {
    if (!showResults || !draft?.result || !finishedHereRef.current || celebratedRef.current === draft.attemptId) return;
    celebratedRef.current = draft.attemptId;
    if (draft.result.score === 100) celebration.showConfetti();
    void checkCelebrations(celebration);
  }, [showResults, draft, celebration]);

  // Leaving the results (not reloading them) ends the attempt for good, so
  // the next visit starts a new one.
  const clearRef = useRef(clear);
  clearRef.current = clear;
  const leaveClearsRef = useRef(false);
  leaveClearsRef.current = status === 'finished' && draft !== null && draft.recorded;
  useEffect(() => {
    mountedRef.current = true;
    mountedScreens.set(id, (mountedScreens.get(id) ?? 0) + 1);
    return () => {
      mountedRef.current = false;
      mountedScreens.set(id, (mountedScreens.get(id) ?? 1) - 1);
      if (!leaveClearsRef.current) return;
      setTimeout(() => {
        if ((mountedScreens.get(id) ?? 0) > 0) return;
        clearRef.current();
        void sync.drafts.remove(`quiz-take:${id}`).catch(() => {});
      }, 0);
    };
  }, [id]);

  // Nothing — no question, no "not found" — until local data and the saved
  // attempt have both been read.
  if (loading || !ready) return <Placeholder />;

  if (!quiz) {
    return (
      <div className="mx-auto max-w-md py-16 text-center" data-testid="quiz-not-found">
        <p className="mb-4 font-body font-semibold text-pg-text">Quiz not found</p>
        <button type="button" onClick={() => navigate('/quizzes')} className="pg-btn pg-btn-outline">
          Back to Quizzes
        </button>
      </div>
    );
  }

  const update = (operation: (current: AttemptDraft) => AttemptDraft) =>
    setValue((current) => (isAttemptDraft(current, id) ? operation(current) : current));

  const retake = () => {
    if (blocker) {
      toast.error(blocker, { id: `start-blocked-${id}` });
      return;
    }
    finishedHereRef.current = false;
    setRecordFailed(false);
    setValue(newAttempt(quiz, newId()));
  };

  if (showResults && draft?.result) {
    const { result } = draft;
    const byId = new Map(quiz.questions.map((q) => [q.id, q]));
    const difficulty = quiz.difficulty ? DIFFICULTY_CONFIG[quiz.difficulty] : null;

    return (
      <div className="mx-auto w-full min-w-0 max-w-4xl" data-testid="quiz-results" data-score={result.score}>
        <div className="rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 text-center shadow-clay-coral sm:p-8">
          <h1 className="mb-1 font-heading text-2xl font-bold text-pg-navy sm:text-3xl">Quiz completed!</h1>
          <p className="mb-6 font-body text-pg-text-secondary [overflow-wrap:anywhere]">{quiz.title}</p>

          <div className="mb-6 grid grid-cols-3 gap-2 sm:gap-6">
            <div className="min-w-0">
              <p className="font-heading text-2xl font-bold text-pg-coral sm:text-4xl" data-testid="quiz-results-correct">
                {result.correct}/{result.total}
              </p>
              <p className="text-sm font-body text-pg-text-secondary">Correct</p>
            </div>
            <div className="min-w-0">
              <p className="font-heading text-2xl font-bold text-pg-indigo sm:text-4xl" data-testid="quiz-results-score">
                {result.score}%
              </p>
              <p className="text-sm font-body text-pg-text-secondary">Score</p>
            </div>
            <div className="min-w-0">
              <p className="font-heading text-2xl font-bold text-pg-teal sm:text-4xl">{formatDuration(result.timeSpent)}</p>
              <p className="text-sm font-body text-pg-text-secondary">Time</p>
            </div>
          </div>

          {difficulty && (
            <p className="mb-6">
              <span className="rounded-full border-2 border-[color:var(--pg-border)] px-3 py-1 text-sm font-body font-semibold text-pg-text">{difficulty.label} difficulty</span>
            </p>
          )}

          {recordFailed && !draft.recorded && (
            <div role="alert" data-testid="quiz-results-unsaved" className="mb-6 flex min-w-0 flex-wrap items-center justify-center gap-3 rounded-xl border-2 border-pg-yellow bg-pg-yellow/15 px-3 py-2 text-sm font-body text-pg-text">
              <span className="min-w-0">This result could not be stored on this device yet.</span>
              <button type="button" onClick={() => setRecordTry((count) => count + 1)} className="rounded-lg border-2 border-pg-navy px-3 py-1 font-semibold text-pg-navy hover:bg-pg-cream">
                Try again
              </button>
            </div>
          )}

          <ol className="mb-6 space-y-3 text-left">
            {result.answers.map((answer, index) => {
              const question = byId.get(answer.questionId);
              if (!question) return null;
              return (
                <li
                  key={answer.questionId}
                  data-testid="quiz-result-row"
                  data-correct={answer.isCorrect}
                  className={cn('min-w-0 rounded-lg border-2 p-3 sm:p-4', answer.isCorrect ? 'border-pg-teal bg-pg-teal/10' : 'border-pg-coral bg-pg-coral/10')}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    {answer.isCorrect ? (
                      <CheckCircle aria-label="Correct" className="mt-0.5 h-5 w-5 shrink-0 text-pg-teal" />
                    ) : (
                      <XCircle aria-label="Incorrect" className="mt-0.5 h-5 w-5 shrink-0 text-pg-coral" />
                    )}
                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <p className="mb-1 font-body font-semibold text-pg-text">
                        {index + 1}. {question.question}
                      </p>
                      {!answer.isCorrect && (
                        <>
                          {answer.selectedOption >= 0 && question.options[answer.selectedOption] !== undefined && (
                            <p className="text-sm font-body text-pg-text-secondary">Your answer: {question.options[answer.selectedOption]}</p>
                          )}
                          <p className="text-sm font-body text-pg-text-secondary">Correct answer: {question.options[question.correctAnswer]}</p>
                        </>
                      )}
                      {question.explanation && <p className="mt-2 text-sm font-body text-pg-text-secondary">{question.explanation}</p>}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          <div className="flex flex-col-reverse justify-center gap-3 sm:flex-row">
            <button
              type="button"
              data-testid="quiz-results-back"
              // Leaving this screen is what ends the attempt (see the cleanup above).
              onClick={() => navigate('/quizzes')}
              className="pg-btn pg-btn-outline justify-center"
            >
              Back to Quizzes
            </button>
            <button type="button" data-testid="quiz-retake" onClick={retake} className="pg-btn pg-btn-coral justify-center">
              Retake Quiz
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'finished') {
    return (
      <div data-testid="quiz-finishing" role="status" className="mx-auto flex min-h-[50vh] max-w-4xl items-center justify-center gap-2 font-body text-pg-text-secondary">
        <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
        Saving your result…
      </div>
    );
  }

  if (blocker) {
    return (
      <div className="mx-auto max-w-md py-16 text-center" data-testid="quiz-not-startable">
        <AlertTriangle aria-hidden="true" className="mx-auto mb-3 h-8 w-8 text-pg-yellow" />
        <h1 className="mb-2 font-heading text-xl text-pg-navy [overflow-wrap:anywhere]">{quiz.title}</h1>
        <p className="mb-6 font-body text-pg-text" role="alert">
          {blocker}
        </p>
        <div className="flex flex-col-reverse justify-center gap-3 sm:flex-row">
          <button type="button" onClick={() => navigate('/quizzes')} className="pg-btn pg-btn-outline justify-center">
            Back to Quizzes
          </button>
          <button type="button" onClick={() => navigate(`/quiz/${id}/edit`)} className="pg-btn pg-btn-coral justify-center">
            <Pencil aria-hidden="true" className="h-4 w-4" />
            Edit quiz
          </button>
        </div>
      </div>
    );
  }

  const currentId = draft ? draft.order[draft.index] : undefined;
  const question = currentId !== undefined ? quiz.questions.find((q) => q.id === currentId) : undefined;
  // The attempt is created, or realigned after a quiz edit, in the effect above.
  if (!draft || !question) return <Placeholder />;

  const total = draft.order.length;
  const last = isLastQuestion(draft);
  const answered = (questionId: string) => Object.prototype.hasOwnProperty.call(draft.answers, questionId);
  const progress = (questionNumber / Math.max(total, 1)) * 100;

  const handleFinish = () => {
    const now = new Date();
    finishedHereRef.current = true;
    update((current) => finishAttempt(current, quiz.questions, now));
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-4xl" data-testid="quiz-take-page">
      <div className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-teal sm:mb-6 sm:p-6">
        <div className="mb-3 flex min-w-0 items-start justify-between gap-3">
          <h1 className="min-w-0 font-heading text-xl font-bold text-pg-navy [overflow-wrap:anywhere] sm:text-2xl">{quiz.title}</h1>
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex items-center gap-1.5 font-body text-pg-text-secondary" aria-label="Time spent">
              <Clock aria-hidden="true" className="h-5 w-5" />
              <span data-testid="quiz-timer">{formatDuration(draft.elapsedMs / 1000)}</span>
            </div>
            <button
              type="button"
              data-testid="quiz-exit"
              onClick={() => navigate('/quizzes')}
              aria-label="Leave quiz (your progress is kept)"
              title="Leave quiz — your progress is kept"
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg border-2 border-[color:var(--pg-border)] text-pg-navy hover:bg-pg-cream"
            >
              <X aria-hidden="true" className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="pg-xp-track" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={questionNumber}>
          <div className="pg-xp-fill bg-gradient-to-r from-pg-coral to-pg-indigo transition-all duration-300" style={{ width: `${progress}%` }} />
        </div>
        <p className="mt-2 text-sm font-body text-pg-text-secondary" data-testid="quiz-progress" data-index={draft.index} data-total={total}>
          Question {questionNumber} of {total}
        </p>
      </div>

      <div
        className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-yellow sm:mb-6 sm:p-8"
        data-testid="quiz-question"
        data-question-id={question.id}
        data-index={draft.index}
      >
        <h2 className="mb-5 font-heading text-lg font-bold text-pg-navy [overflow-wrap:anywhere] sm:text-xl">{question.question}</h2>

        <div className="space-y-3" role="group" aria-label="Answers">
          {question.options.map((option, index) => {
            const isSelected = draft.selection === index;
            const isCorrect = index === question.correctAnswer;
            const showAsCorrect = draft.showFeedback && isCorrect;
            const showAsIncorrect = draft.showFeedback && isSelected && !isCorrect;

            return (
              <button
                key={index}
                type="button"
                data-testid="quiz-option"
                data-index={index}
                data-state={showAsCorrect ? 'correct' : showAsIncorrect ? 'incorrect' : isSelected ? 'selected' : 'idle'}
                aria-pressed={isSelected}
                onClick={() => update((current) => selectOption(current, index))}
                disabled={draft.showFeedback}
                className={cn(
                  'w-full min-w-0 rounded-lg border-2 p-3 text-left transition-colors sm:p-4',
                  showAsCorrect
                    ? 'border-pg-teal bg-pg-teal/20'
                    : showAsIncorrect
                      ? 'border-pg-coral bg-pg-coral/20'
                      : isSelected
                        ? 'border-pg-indigo bg-pg-indigo/20'
                        : 'border-pg-navy/30 hover:border-pg-navy/60 hover:bg-pg-cream',
                  draft.showFeedback && 'cursor-not-allowed',
                )}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2',
                      showAsCorrect
                        ? 'border-pg-teal bg-pg-teal'
                        : showAsIncorrect
                          ? 'border-pg-coral bg-pg-coral'
                          : isSelected
                            ? 'border-pg-indigo bg-pg-indigo'
                            : 'border-pg-navy/40',
                    )}
                  >
                    {showAsCorrect ? (
                      <CheckCircle className="h-4 w-4 text-white" />
                    ) : showAsIncorrect ? (
                      <XCircle className="h-4 w-4 text-white" />
                    ) : isSelected ? (
                      <span className="h-2 w-2 rounded-full bg-white" />
                    ) : null}
                  </span>
                  <span className={cn('min-w-0 font-body text-pg-text [overflow-wrap:anywhere]', (showAsCorrect || showAsIncorrect) && 'font-semibold')}>{option}</span>
                  {showAsCorrect && <span className="sr-only"> (correct answer)</span>}
                  {showAsIncorrect && <span className="sr-only"> (your answer, incorrect)</span>}
                </span>
              </button>
            );
          })}
        </div>

        {draft.showFeedback && question.explanation && (
          <div className="mt-5 rounded-lg border-2 border-pg-teal bg-pg-teal/10 p-3 sm:p-4" data-testid="quiz-explanation">
            <p className="text-sm font-body text-pg-text [overflow-wrap:anywhere]">
              <strong className="font-semibold">Explanation:</strong> {question.explanation}
            </p>
          </div>
        )}
      </div>

      {/* One dot per question. The row wraps, so a long quiz never pushes the buttons off screen. */}
      <div className="mb-4 flex min-w-0 flex-wrap items-center justify-center gap-1.5" data-testid="quiz-dots" aria-hidden="true">
        {draft.order.map((questionId, index) => (
          <span
            key={questionId}
            className={cn(
              'h-2 rounded-full transition-all duration-200',
              index === draft.index ? 'w-6 bg-pg-indigo' : answered(questionId) ? 'w-2 bg-pg-indigo/50' : 'w-2 bg-pg-navy/20',
            )}
          />
        ))}
      </div>

      <div className="flex min-w-0 items-center justify-between gap-3">
        <button
          type="button"
          data-testid="quiz-previous"
          onClick={() => update(goPrevious)}
          disabled={draft.index === 0}
          className="pg-btn pg-btn-outline disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ChevronLeft aria-hidden="true" className="h-5 w-5" />
          <span className="hidden sm:inline">Previous</span>
          <span className="sr-only sm:hidden">Previous</span>
        </button>

        {!draft.showFeedback ? (
          <button
            type="button"
            data-testid="quiz-submit"
            onClick={() => update(submitAnswer)}
            disabled={draft.selection === null}
            className="pg-btn pg-btn-coral disabled:cursor-not-allowed disabled:opacity-50"
          >
            Submit
          </button>
        ) : last ? (
          <button type="button" data-testid="quiz-finish" onClick={handleFinish} className="pg-btn pg-btn-coral">
            Finish Quiz
          </button>
        ) : (
          <button type="button" data-testid="quiz-next" onClick={() => update(goNext)} className="pg-btn pg-btn-coral">
            Next
            <ChevronRight aria-hidden="true" className="h-5 w-5" />
          </button>
        )}
      </div>
    </div>
  );
};

export const QuizTakePage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  if (!id) return <Placeholder />;
  // Keyed so another quiz gets its own draft, timer and attempt.
  return <QuizTakeScreen key={id} id={id} />;
};
