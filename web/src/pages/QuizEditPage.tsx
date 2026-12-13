import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, Loader2, Play, Plus, Redo2, Shuffle, Undo2 } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { cn } from '@/lib/utils';
import { Select } from '@/components/ui/Select';
import { useUndoableState } from '@/hooks/useUndoableState';
import { QuestionFields } from '@/components/quiz/QuestionFields';
import { TagsInput } from '@/components/quiz/TagsInput';
import { newId } from '@/components/quiz/newId';
import {
  CommitQueue,
  EDITOR_DRAFT_VERSION,
  addOption,
  addQuestion,
  applyText,
  docEqual,
  editSnapshot,
  moveQuestion,
  removeOption,
  removeQuestion,
  restoreEditor,
  seededRandom,
  setCategory,
  setCorrectAnswer,
  setDifficulty,
  setTags,
  shuffleQuestions,
  startBlocker,
  targetKey,
  toEditorDoc,
  viewSnapshot,
  type CommitStatus,
  type EditorDoc,
  type EditorDraft,
  type PendingText,
  type Rebase,
  type Snapshot,
  type TextTarget,
} from '@/components/quiz/quizEditor';
import { sync, useDraft, useQuiz } from '@/sync';
import type { Quiz } from '@/sync';
import { DIFFICULTY_OPTIONS, categoryOptions, isQuizDifficulty } from '@/types/quiz.types';

/** A pause this long ends a burst of typing: the burst becomes one undo step and is saved. */
const TYPING_PAUSE_MS = 700;
const HISTORY_LIMIT = 100;
const LEAVE_WAIT_MS = 3000;

const fieldClass =
  'block w-full min-w-0 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3.5 py-2.5 text-base font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none focus:ring-0';
const toolButton =
  'inline-flex min-h-[2.5rem] items-center justify-center gap-1.5 rounded-xl border-2 border-pg-navy bg-pg-surface px-3 py-2 text-sm font-body font-semibold text-pg-navy transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40';

interface QuizEditorProps {
  quiz: Quiz;
  initialDraft: unknown;
  saveDraft: (draft: EditorDraft) => void;
  clearDraft: () => void;
}

const QuizEditor: React.FC<QuizEditorProps> = ({ quiz, initialDraft, saveDraft, clearDraft }) => {
  const navigate = useNavigate();
  const quizId = quiz.id;

  // Everything below starts from the quiz and draft as they were when the
  // editor opened; later changes to the stored quiz arrive through `reconcile`.
  const [boot] = useState(() => restoreEditor(toEditorDoc(quiz), initialDraft, quizId));
  const [queue] = useState(
    () =>
      new CommitQueue({
        committed: toEditorDoc(quiz),
        commit: (patch) => sync.quizzes.update(quizId, patch),
        read: async () => {
          const stored = await sync.quizzes.get(quizId);
          return stored ? toEditorDoc(stored) : null;
        },
      }),
  );

  const { state: snapshot, set, undo, redo, canUndo, canRedo, history } = useUndoableState<Snapshot>(boot.history, { limit: HISTORY_LIMIT });
  const [rebases, setRebases] = useState<Rebase[]>(boot.rebases);
  const rebasesRef = useRef(rebases);
  const [pending, setPending] = useState<PendingText | null>(boot.pending);
  const pendingRef = useRef(pending);
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<CommitStatus>('saved');
  const [, setCommitTick] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const closedRef = useRef(false);
  const focusQuestionRef = useRef<string | null>(null);

  const doc = useMemo(() => viewSnapshot(snapshot, rebases), [snapshot, rebases]);
  const shown = useMemo(() => (pending ? applyText(doc, pending) : doc), [doc, pending]);
  const docRef = useRef(doc);
  docRef.current = doc;

  // ── saving ──────────────────────────────────────────────────────────

  useEffect(() => {
    queue.listen({
      onStatus: (next) => setStatus(next),
      onCommitted: () => setCommitTick((tick) => tick + 1),
      onRebase: (rebase) => {
        rebasesRef.current = [...rebasesRef.current, rebase];
        setRebases(rebasesRef.current);
      },
    });
    setStatus(queue.status);
    if (queue.status === 'error') queue.retryNow();
    return () => {
      queue.listen({});
      queue.stopTimers();
      // Keystrokes that never became a step still have to reach the store.
      // The queue outlives the screen and finishes on its own.
      if (pendingRef.current) queue.enqueue(applyText(docRef.current, pendingRef.current));
    };
  }, [queue]);

  // Every state the editor shows goes to the queue, in the order shown.
  useEffect(() => {
    queue.enqueue(doc);
  }, [queue, doc]);

  // The stored quiz changed: either our own commit coming back, or background
  // sync. The queue tells them apart once everything before it is committed.
  useEffect(() => {
    queue.reconcile();
  }, [queue, quiz]);

  const committed = queue.committed;
  useEffect(() => {
    if (closedRef.current) return;
    saveDraft({ v: EDITOR_DRAFT_VERSION, quizId, history, rebases, committed, pending });
  }, [saveDraft, quizId, history, rebases, committed, pending]);

  // ── editing ─────────────────────────────────────────────────────────

  const apply = useCallback(
    (operation: (current: EditorDoc) => EditorDoc) => {
      // Captured now, not inside the updater: the updater must give the same
      // answer every time React runs it.
      const known = rebasesRef.current;
      set((current) => editSnapshot(current, known, operation));
    },
    [set],
  );

  const flushPending = useCallback(() => {
    if (pauseTimer.current !== null) clearTimeout(pauseTimer.current);
    pauseTimer.current = null;
    const text = pendingRef.current;
    if (!text) return;
    pendingRef.current = null;
    setPending(null);
    apply((current) => applyText(current, text));
  }, [apply]);

  /** An edit that is its own undo step. Typed text still waiting becomes a step first. */
  const step = useCallback(
    (operation: (current: EditorDoc) => EditorDoc) => {
      flushPending();
      apply(operation);
    },
    [apply, flushPending],
  );

  const onText = useCallback(
    (target: TextTarget, value: string) => {
      const current = pendingRef.current;
      if (current && targetKey(current.target) !== targetKey(target)) flushPending();
      pendingRef.current = { target, value };
      setPending(pendingRef.current);
      if (pauseTimer.current !== null) clearTimeout(pauseTimer.current);
      pauseTimer.current = setTimeout(flushPending, TYPING_PAUSE_MS);
    },
    [flushPending],
  );

  const onTextBlur = useCallback(
    (target: TextTarget) => {
      const current = pendingRef.current;
      if (current && targetKey(current.target) === targetKey(target)) flushPending();
    },
    [flushPending],
  );

  const handleUndo = useCallback(() => {
    flushPending();
    undo();
  }, [flushPending, undo]);

  const handleRedo = useCallback(() => {
    flushPending();
    redo();
  }, [flushPending, redo]);

  // Text restored from a draft (typed just before a reload or crash) becomes a step right away.
  useEffect(() => {
    flushPending();
    return () => {
      if (pauseTimer.current !== null) clearTimeout(pauseTimer.current);
      pauseTimer.current = null;
    };
  }, [flushPending]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'z') {
        // One history for the whole editor, including while a field has focus.
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
      } else if (key === 'y') {
        event.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  useEffect(() => {
    const id = focusQuestionRef.current;
    if (!id) return;
    const field = document.getElementById(`q-${id}`);
    if (!field) return;
    focusQuestionRef.current = null;
    field.focus({ preventScroll: true });
    field.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [shown.questions]);

  const handleAdd = () => {
    const id = newId();
    focusQuestionRef.current = id;
    step((current) => addQuestion(current, id));
  };

  const handleShuffle = () => {
    const seed = Math.floor(Math.random() * 0xffffffff);
    step((current) => shuffleQuestions(current, seededRandom(seed)));
  };

  // ── leaving ─────────────────────────────────────────────────────────

  const leave = async (to: string) => {
    if (leaving) return;
    const final = pendingRef.current ? applyText(docRef.current, pendingRef.current) : docRef.current;
    flushPending();
    queue.enqueue(final);
    setLeaving(true);
    await Promise.race([queue.whenIdle(), new Promise<void>((resolve) => setTimeout(resolve, LEAVE_WAIT_MS))]);
    if (queue.status === 'saved') {
      // Finished: the undo history is no longer needed. If something is still
      // unsaved the draft stays, and reopening the editor completes the save.
      closedRef.current = true;
      clearDraft();
    }
    navigate(to);
  };

  const handleStart = () => {
    const final = pendingRef.current ? applyText(docRef.current, pendingRef.current) : docRef.current;
    const blocker = startBlocker(final);
    if (blocker) {
      toast.error(blocker, { id: `start-blocked-${quizId}` });
      return;
    }
    void leave(`/quiz/${quizId}/take`);
  };

  const saveState: 'saved' | 'saving' | 'error' =
    status === 'error' ? 'error' : pending !== null || status === 'saving' || !docEqual(doc, committed) ? 'saving' : 'saved';
  const incomplete = shown.questions.filter((question) => startBlocker({ questions: [question] }) !== null).length;

  return (
    <div className="mx-auto w-full min-w-0 max-w-4xl" data-testid="quiz-edit-page" data-quiz-id={quizId}>
      <div className="mb-4 flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-teal sm:p-5">
        <button
          type="button"
          data-testid="edit-done"
          onClick={() => void leave('/quizzes')}
          disabled={leaving}
          aria-label="Done, back to quizzes"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[color:var(--pg-border)] text-pg-navy hover:bg-pg-cream"
        >
          <ArrowLeft aria-hidden="true" className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="font-heading text-2xl text-pg-navy">Edit quiz</h1>
          <p className="text-sm font-body text-pg-text-secondary">Changes save automatically.</p>
        </div>
        <button type="button" data-testid="edit-start" onClick={handleStart} disabled={leaving} className="btn-gradient inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2.5 font-heading text-white disabled:opacity-50">
          <Play aria-hidden="true" className="h-4 w-4" />
          Start
        </button>
      </div>

      <section aria-label="Quiz details" className="mb-4 space-y-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 sm:p-6">
        <div>
          <label htmlFor="quiz-title" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
            Title
          </label>
          <input
            id="quiz-title"
            type="text"
            data-testid="quiz-title-input"
            value={shown.title}
            maxLength={300}
            onChange={(event) => onText({ field: 'title' }, event.target.value)}
            onBlur={() => onTextBlur({ field: 'title' })}
            placeholder="Quiz title"
            className={fieldClass}
          />
          {!shown.title.trim() && (
            <p role="status" className="mt-1 text-sm font-body text-pg-text-secondary">
              A quiz without a title is listed as &ldquo;Untitled quiz&rdquo;.
            </p>
          )}
        </div>
        <div>
          <label htmlFor="quiz-description" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
            Description <span className="font-normal text-pg-text-secondary">(optional)</span>
          </label>
          <textarea
            id="quiz-description"
            data-testid="quiz-description-input"
            value={shown.description}
            maxLength={2000}
            onChange={(event) => onText({ field: 'description' }, event.target.value)}
            onBlur={() => onTextBlur({ field: 'description' })}
            placeholder="What is this quiz about?"
            rows={2}
            className={cn(fieldClass, 'resize-y')}
          />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor="quiz-difficulty" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
              Difficulty
            </label>
            <Select
              id="quiz-difficulty"
              data-testid="quiz-difficulty-select"
              value={shown.difficulty ?? ''}
              onChange={(event) => {
                const next = isQuizDifficulty(event.target.value) ? event.target.value : null;
                step((current) => setDifficulty(current, next));
              }}
              options={[{ value: '', label: 'No difficulty' }, ...DIFFICULTY_OPTIONS]}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="quiz-category" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
              Category
            </label>
            <Select
              id="quiz-category"
              data-testid="quiz-category-select"
              value={shown.category ?? ''}
              onChange={(event) => {
                const next = event.target.value;
                step((current) => setCategory(current, next));
              }}
              options={[{ value: '', label: 'No category' }, ...categoryOptions(shown.category)]}
            />
          </div>
        </div>
        <div>
          <label htmlFor="quiz-tags" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
            Tags
          </label>
          <TagsInput id="quiz-tags" testId="quiz-tags-input" value={shown.tags} onChange={(tags) => step((current) => setTags(current, tags))} />
        </div>
      </section>

      {/* Toolbar. Sticks under the app header so Undo is always within reach. */}
      <div
        role="toolbar"
        aria-label="Questions"
        data-testid="edit-toolbar"
        className="sticky top-16 z-20 mb-4 flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border-3 border-pg-navy bg-pg-surface p-3"
      >
        <button type="button" data-testid="edit-add" onClick={handleAdd} className={cn(toolButton, 'bg-pg-teal/20')}>
          <Plus aria-hidden="true" className="h-4 w-4" />
          Add
        </button>
        <button type="button" data-testid="edit-shuffle" onClick={handleShuffle} disabled={shown.questions.length < 2} className={toolButton}>
          <Shuffle aria-hidden="true" className="h-4 w-4" />
          Shuffle
        </button>
        <button type="button" data-testid="edit-undo" onClick={handleUndo} disabled={!canUndo && pending === null} title="Undo (Ctrl+Z)" className={toolButton}>
          <Undo2 aria-hidden="true" className="h-4 w-4" />
          Undo
        </button>
        <button type="button" data-testid="edit-redo" onClick={handleRedo} disabled={!canRedo || pending !== null} title="Redo (Ctrl+Shift+Z)" className={toolButton}>
          <Redo2 aria-hidden="true" className="h-4 w-4" />
          Redo
        </button>
        <span
          role="status"
          aria-live="polite"
          data-testid="edit-save-status"
          data-state={saveState}
          className={cn('ml-auto inline-flex min-w-0 items-center gap-1.5 text-sm font-body font-semibold', saveState === 'error' ? 'text-pg-coral' : 'text-pg-text-secondary')}
        >
          {saveState === 'saved' && (
            <>
              <Check aria-hidden="true" className="h-4 w-4 shrink-0" />
              Saved
            </>
          )}
          {saveState === 'saving' && (
            <>
              <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />
              Saving…
            </>
          )}
          {saveState === 'error' && (
            <>
              <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
              Couldn&rsquo;t save — retrying
            </>
          )}
        </span>
      </div>

      {incomplete > 0 && (
        <p data-testid="edit-incomplete-note" role="status" className="mb-4 flex min-w-0 items-start gap-2 rounded-xl border-2 border-pg-yellow bg-pg-yellow/15 px-3 py-2 text-sm font-body text-pg-text">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0">
            {incomplete === 1 ? '1 question is' : `${incomplete} questions are`} not finished. Everything is saved; the quiz can be started once {incomplete === 1 ? 'it is' : 'they are'} complete.
          </span>
        </p>
      )}

      {shown.questions.length === 0 ? (
        <div data-testid="edit-empty" className="rounded-2xl border-2 border-dashed border-[color:var(--pg-border)] p-8 text-center">
          <p className="mb-4 font-body text-pg-text-secondary">This quiz has no questions yet.</p>
          <button type="button" onClick={handleAdd} className={cn(toolButton, 'bg-pg-teal/20')}>
            <Plus aria-hidden="true" className="h-4 w-4" />
            Add a question
          </button>
        </div>
      ) : (
        <div className="space-y-4" data-testid="edit-rows">
          {shown.questions.map((question, index) => (
            <QuestionFields
              key={question.id}
              question={question}
              index={index}
              total={shown.questions.length}
              onText={onText}
              onTextBlur={onTextBlur}
              onCorrect={(optionIndex) => step((current) => setCorrectAnswer(current, question.id, optionIndex))}
              onAddOption={() => step((current) => addOption(current, question.id))}
              onRemoveOption={(optionIndex) => step((current) => removeOption(current, question.id, optionIndex))}
              onMoveUp={() => step((current) => moveQuestion(current, question.id, -1))}
              onMoveDown={() => step((current) => moveQuestion(current, question.id, 1))}
              onRemove={() => step((current) => removeQuestion(current, question.id))}
            />
          ))}
        </div>
      )}
    </div>
  );
};

const Placeholder: React.FC = () => <div data-testid="quiz-edit-loading" aria-busy="true" className="mx-auto min-h-[50vh] w-full max-w-4xl" />;

const QuizEditScreen: React.FC<{ id: string }> = ({ id }) => {
  const navigate = useNavigate();
  const { data: quiz, loading } = useQuiz(id);
  const { value, setValue, clear, ready } = useDraft<EditorDraft | null>(`quiz-edit:${id}`, null);
  const saveDraft = useCallback((draft: EditorDraft) => setValue(draft), [setValue]);

  // Nothing — in particular no "not found" — until the local data has been read.
  if (loading || !ready) return <Placeholder />;

  if (!quiz) {
    return (
      <div className="mx-auto max-w-md py-16 text-center" data-testid="quiz-not-found">
        <p className="mb-4 font-body font-semibold text-pg-text">This quiz is not on this device. It may have been deleted.</p>
        <button type="button" onClick={() => navigate('/quizzes')} className="pg-btn pg-btn-outline">
          Back to quizzes
        </button>
      </div>
    );
  }

  return <QuizEditor quiz={quiz} initialDraft={value} saveDraft={saveDraft} clearDraft={clear} />;
};

export const QuizEditPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  if (!id) return <Placeholder />;
  // Keyed so a different quiz gets a fresh editor, history and queue.
  return <QuizEditScreen key={id} id={id} />;
};
