/**
 * State of one quiz attempt, kept as a plain serializable value so the whole
 * attempt can live in a draft and survive a reload or a crash. Answers are
 * keyed by question id and the attempt carries its own queue of question
 * ids, so a quiz edited on another device mid-attempt cannot shift answers
 * onto the wrong questions.
 */
import type { Quiz, QuizAttemptInput, QuizQuestion } from '@/sync/contract';

export const ATTEMPT_DRAFT_VERSION = 1;

export interface AttemptAnswer {
  questionId: string;
  /** −1 when the question was never answered. */
  selectedOption: number;
  isCorrect: boolean;
}

export interface AttemptResult {
  /** Percentage 0–100. */
  score: number;
  correct: number;
  total: number;
  answers: AttemptAnswer[];
  /** Seconds. */
  timeSpent: number;
  startTime: string;
  endTime: string;
}

export interface AttemptDraft {
  v: typeof ATTEMPT_DRAFT_VERSION;
  attemptId: string;
  quizId: string;
  status: 'in_progress' | 'finished';
  /** Question ids still part of this attempt, in the order they are asked. */
  order: string[];
  index: number;
  /** Submitted answers: question id → option index. */
  answers: Record<string, number>;
  /** Option picked for the current question but not submitted yet. */
  selection: number | null;
  showFeedback: boolean;
  startedAt: string;
  /** Time spent with the quiz open, excluding time the tab was closed. */
  elapsedMs: number;
  result: AttemptResult | null;
  /** True once `sync.quizzes.recordAttempt` has stored the result. */
  recorded: boolean;
}

export function isAttemptDraft(value: unknown, quizId: string): value is AttemptDraft {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as Partial<AttemptDraft>;
  return (
    draft.v === ATTEMPT_DRAFT_VERSION &&
    draft.quizId === quizId &&
    typeof draft.attemptId === 'string' &&
    Array.isArray(draft.order) &&
    typeof draft.index === 'number' &&
    typeof draft.answers === 'object' &&
    draft.answers !== null &&
    (draft.status === 'in_progress' || (draft.status === 'finished' && draft.result != null))
  );
}

export function newAttempt(quiz: Pick<Quiz, 'id' | 'questions'>, attemptId: string, now: Date = new Date()): AttemptDraft {
  return {
    v: ATTEMPT_DRAFT_VERSION,
    attemptId,
    quizId: quiz.id,
    status: 'in_progress',
    order: quiz.questions.map((q) => q.id),
    index: 0,
    answers: {},
    selection: null,
    showFeedback: false,
    startedAt: now.toISOString(),
    elapsedMs: 0,
    result: null,
    recorded: false,
  };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Bring an in-progress attempt in line with the quiz as it is now: questions
 * that vanished leave the queue (with their answers), new ones join the end,
 * and the student stays on the question they were on when it still exists.
 * Returns the same object when nothing needed to change.
 */
export function reconcileAttempt(draft: AttemptDraft, quiz: Pick<Quiz, 'questions'>): AttemptDraft {
  if (draft.status !== 'in_progress') return draft;
  const byId = new Map(quiz.questions.map((q) => [q.id, q]));
  const known = new Set(draft.order);
  const order = [...draft.order.filter((id) => byId.has(id)), ...quiz.questions.filter((q) => !known.has(q.id)).map((q) => q.id)];

  const answers: Record<string, number> = {};
  let answersChanged = false;
  for (const [id, option] of Object.entries(draft.answers)) {
    const question = byId.get(id);
    // An answer pointing at an option that no longer exists cannot be scored.
    if (question && option >= 0 && option < question.options.length) answers[id] = option;
    else answersChanged = true;
  }

  const currentId = draft.order[draft.index];
  let index = currentId !== undefined ? order.indexOf(currentId) : -1;
  let selection = draft.selection;
  let showFeedback = draft.showFeedback;
  if (index === -1) {
    // The current question is gone; whatever now sits in its place is next.
    index = Math.max(0, Math.min(draft.index, order.length - 1));
    selection = null;
    showFeedback = false;
  }
  const current = byId.get(order[index]);
  if (current) {
    const answered = Object.prototype.hasOwnProperty.call(answers, current.id);
    if (answered) {
      selection = answers[current.id];
      showFeedback = true;
    } else {
      showFeedback = false;
      if (selection !== null && (selection < 0 || selection >= current.options.length)) selection = null;
    }
  } else {
    selection = null;
    showFeedback = false;
  }

  if (
    sameIds(order, draft.order) &&
    !answersChanged &&
    index === draft.index &&
    selection === draft.selection &&
    showFeedback === draft.showFeedback
  ) {
    return draft;
  }
  return { ...draft, order, answers, index, selection, showFeedback };
}

export function selectOption(draft: AttemptDraft, option: number): AttemptDraft {
  if (draft.status !== 'in_progress' || draft.showFeedback || draft.selection === option) return draft;
  return { ...draft, selection: option };
}

/** Lock in the picked option for the current question and show its feedback. */
export function submitAnswer(draft: AttemptDraft): AttemptDraft {
  const id = draft.order[draft.index];
  if (draft.status !== 'in_progress' || draft.showFeedback || draft.selection === null || id === undefined) return draft;
  return { ...draft, answers: { ...draft.answers, [id]: draft.selection }, showFeedback: true };
}

function goTo(draft: AttemptDraft, index: number): AttemptDraft {
  if (draft.status !== 'in_progress' || index < 0 || index >= draft.order.length || index === draft.index) return draft;
  const id = draft.order[index];
  const answered = Object.prototype.hasOwnProperty.call(draft.answers, id);
  return { ...draft, index, selection: answered ? draft.answers[id] : null, showFeedback: answered };
}

export function goNext(draft: AttemptDraft): AttemptDraft {
  return goTo(draft, draft.index + 1);
}

export function goPrevious(draft: AttemptDraft): AttemptDraft {
  return goTo(draft, draft.index - 1);
}

export function isLastQuestion(draft: AttemptDraft): boolean {
  return draft.index >= draft.order.length - 1;
}

export function scoreAttempt(draft: AttemptDraft, questions: readonly QuizQuestion[], now: Date = new Date()): AttemptResult {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answers: AttemptAnswer[] = [];
  for (const id of draft.order) {
    const question = byId.get(id);
    if (!question) continue;
    const answered = Object.prototype.hasOwnProperty.call(draft.answers, id);
    const selectedOption = answered ? draft.answers[id] : -1;
    answers.push({ questionId: id, selectedOption, isCorrect: answered && selectedOption === question.correctAnswer });
  }
  const correct = answers.filter((a) => a.isCorrect).length;
  const total = answers.length;
  return {
    score: total > 0 ? Math.round((correct / total) * 100) : 0,
    correct,
    total,
    answers,
    timeSpent: Math.max(0, Math.round(draft.elapsedMs / 1000)),
    startTime: draft.startedAt,
    endTime: now.toISOString(),
  };
}

/** Close the attempt. The result is frozen here so a later quiz edit cannot change a finished score. */
export function finishAttempt(draft: AttemptDraft, questions: readonly QuizQuestion[], now: Date = new Date()): AttemptDraft {
  if (draft.status !== 'in_progress') return draft;
  return { ...draft, status: 'finished', result: scoreAttempt(draft, questions, now), recorded: false, selection: null };
}

export function toAttemptInput(draft: AttemptDraft): QuizAttemptInput | null {
  if (draft.status !== 'finished' || !draft.result) return null;
  const { score, total, answers, timeSpent, startTime, endTime } = draft.result;
  return { id: draft.attemptId, quizId: draft.quizId, score, totalQuestions: total, answers, timeSpent, startTime, endTime };
}

const recording = new Map<string, Promise<void>>();

/**
 * Run `record` at most once per attempt id for the lifetime of the page, no
 * matter how many times it is asked (StrictMode runs effects twice; a
 * re-render can ask again before the first call has settled). A failed call
 * is forgotten so it can be retried.
 */
export function recordOnce(attemptId: string, record: () => Promise<void>): Promise<void> {
  const existing = recording.get(attemptId);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(record)
    .catch((error) => {
      recording.delete(attemptId);
      throw error;
    });
  recording.set(attemptId, promise);
  return promise;
}

/** Test hook. */
export function resetRecordedAttempts(): void {
  recording.clear();
}

export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
