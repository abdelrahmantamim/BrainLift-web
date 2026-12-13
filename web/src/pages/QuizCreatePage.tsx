import React, { useMemo, useRef, useState } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { cn } from '@/lib/utils';
import { Select } from '@/components/ui/Select';
import { QuestionFields } from '@/components/quiz/QuestionFields';
import { TagsInput } from '@/components/quiz/TagsInput';
import {
  addOption,
  addQuestion,
  applyText,
  blankQuestion,
  docEqual,
  isQuestionValid,
  moveQuestion,
  removeOption,
  removeQuestion,
  setCategory,
  setCorrectAnswer,
  setDifficulty,
  setTags,
  toQuizQuestion,
  type EditorDoc,
  type EditorQuestion,
  type TextTarget,
} from '@/components/quiz/quizEditor';
import { newId } from '@/components/quiz/newId';
import { sync, useDraft } from '@/sync';
import { DIFFICULTY_OPTIONS, categoryOptions, isQuizDifficulty } from '@/types/quiz.types';

const fieldClass =
  'block w-full min-w-0 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3.5 py-2.5 text-base font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none focus:ring-0';

function isBlank(question: EditorQuestion): boolean {
  return !question.question.trim() && !question.explanation.trim() && question.options.every((option) => !option.trim());
}

function emptyForm(): EditorDoc {
  return { title: '', description: '', difficulty: 'medium', category: 'general', tags: [], questions: [blankQuestion(newId())] };
}

/** A stored draft from an older build, or one damaged in storage, must not crash the form. */
function isForm(value: unknown): value is EditorDoc {
  const form = value as Partial<EditorDoc> | null;
  return (
    typeof form === 'object' &&
    form !== null &&
    typeof form.title === 'string' &&
    typeof form.description === 'string' &&
    Array.isArray(form.tags) &&
    Array.isArray(form.questions) &&
    form.questions.every((q) => q && typeof q.id === 'string' && Array.isArray(q.options))
  );
}

export const QuizCreatePage: React.FC = () => {
  const navigate = useNavigate();
  const initial = useMemo(emptyForm, []);
  const { value, setValue, clear, ready } = useDraft<EditorDoc>('quiz-create', initial);
  const form = isForm(value) ? value : initial;
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);

  // Half-typed text is the draft; every change goes straight into it.
  const change = (operation: (doc: EditorDoc) => EditorDoc) => setValue((current) => operation(isForm(current) ? current : initial));
  const onText = (target: TextTarget, text: string) => change((doc) => applyText(doc, { target, value: text }));

  const kept = form.questions.filter((question) => !isBlank(question));
  const incomplete = kept.filter((question) => !isQuestionValid(question)).length;
  const titleMissing = !form.title.trim();
  const dirty = !docEqual(form, { ...initial, questions: form.questions }) || kept.length > 0;

  const handleSave = async () => {
    if (saving) return;
    setTried(true);
    if (titleMissing) {
      titleRef.current?.focus();
      return;
    }
    if (kept.length === 0) return;
    setSaving(true);
    try {
      await sync.quizzes.create({
        title: form.title.trim(),
        description: form.description.trim() === '' ? null : form.description.trim(),
        // Rows nobody typed in are left out; an unfinished question is saved
        // as it is and can be completed later in the editor.
        questions: kept.map(toQuizQuestion),
        tags: form.tags,
        category: form.category,
        difficulty: form.difficulty,
      });
      clear();
      toast.success(incomplete > 0 ? 'Quiz saved. Finish the incomplete questions before starting it.' : 'Quiz saved');
      navigate('/quizzes');
    } catch (error) {
      const full = error instanceof Error && /quota|storage/i.test(`${error.name} ${error.message}`);
      toast.error(full ? "Couldn't save — storage is full" : "Couldn't save the quiz on this device. Please try again.");
      setSaving(false);
    }
  };

  // Nothing is drawn until the stored draft has been read, so a restored
  // form is never briefly replaced (and then overwritten) by an empty one.
  if (!ready) {
    return <div data-testid="quiz-create-loading" aria-busy="true" className="mx-auto min-h-[50vh] w-full max-w-4xl" />;
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-4xl" data-testid="quiz-create-page">
      <div className="mb-4 flex min-w-0 items-center gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-coral sm:mb-6 sm:p-5">
        <button
          type="button"
          onClick={() => navigate('/quizzes')}
          aria-label="Back to quizzes"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[color:var(--pg-border)] text-pg-navy hover:bg-pg-cream"
        >
          <ArrowLeft aria-hidden="true" className="h-5 w-5" />
        </button>
        <div className="min-w-0">
          <h1 className="font-heading text-2xl text-pg-navy">Create a quiz</h1>
          <p className="text-sm font-body text-pg-text-secondary">Your work is kept on this device as you type.</p>
        </div>
      </div>

      <section aria-label="Quiz details" className="mb-4 space-y-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 sm:mb-6 sm:p-6">
        <div>
          <label htmlFor="quiz-title" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
            Title
          </label>
          <input
            id="quiz-title"
            ref={titleRef}
            type="text"
            data-testid="quiz-title-input"
            value={form.title}
            maxLength={300}
            onChange={(event) => onText({ field: 'title' }, event.target.value)}
            placeholder="e.g. Physics midterm review"
            aria-invalid={tried && titleMissing}
            className={cn(fieldClass, tried && titleMissing && 'border-red-500')}
          />
          {tried && titleMissing && (
            <p role="alert" className="mt-1 text-sm font-body text-pg-coral">
              Give the quiz a title.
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
            value={form.description}
            maxLength={2000}
            onChange={(event) => onText({ field: 'description' }, event.target.value)}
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
              value={form.difficulty ?? ''}
              onChange={(event) => change((doc) => setDifficulty(doc, isQuizDifficulty(event.target.value) ? event.target.value : null))}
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
              value={form.category ?? ''}
              onChange={(event) => change((doc) => setCategory(doc, event.target.value))}
              options={[{ value: '', label: 'No category' }, ...categoryOptions(form.category)]}
            />
          </div>
        </div>
        <div>
          <label htmlFor="quiz-tags" className="mb-1 block text-sm font-body font-semibold text-pg-navy">
            Tags <span className="font-normal text-pg-text-secondary">(optional)</span>
          </label>
          <TagsInput id="quiz-tags" testId="quiz-tags-input" value={form.tags} onChange={(tags) => change((doc) => setTags(doc, tags))} />
        </div>
      </section>

      <div className="space-y-4">
        {form.questions.map((question, index) => (
          <QuestionFields
            key={question.id}
            question={question}
            index={index}
            total={form.questions.length}
            canRemove={form.questions.length > 1}
            showIssues={!isBlank(question)}
            onText={onText}
            onCorrect={(optionIndex) => change((doc) => setCorrectAnswer(doc, question.id, optionIndex))}
            onAddOption={() => change((doc) => addOption(doc, question.id))}
            onRemoveOption={(optionIndex) => change((doc) => removeOption(doc, question.id, optionIndex))}
            onMoveUp={() => change((doc) => moveQuestion(doc, question.id, -1))}
            onMoveDown={() => change((doc) => moveQuestion(doc, question.id, 1))}
            onRemove={() => change((doc) => removeQuestion(doc, question.id))}
          />
        ))}
      </div>

      <button
        type="button"
        data-testid="create-add-question"
        onClick={() => {
          const id = newId();
          change((doc) => addQuestion(doc, id));
        }}
        className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[color:var(--pg-border)] bg-pg-surface p-4 font-body font-semibold text-pg-navy hover:bg-pg-cream"
      >
        <Plus aria-hidden="true" className="h-5 w-5" />
        Add question
      </button>

      <div className="mt-6 flex min-w-0 flex-col gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
        <p className="min-w-0 text-sm font-body text-pg-text-secondary" role="status" data-testid="create-summary">
          {tried && !titleMissing && kept.length === 0
            ? 'Write at least one question before saving.'
            : `${kept.length} question${kept.length === 1 ? '' : 's'}${incomplete > 0 ? ` · ${incomplete} not finished yet` : ''}`}
        </p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          {dirty && (
            <button
              type="button"
              data-testid="create-quiz-discard"
              onClick={() => {
                clear();
                setTried(false);
              }}
              className="rounded-xl border-2 border-[color:var(--pg-border)] px-4 py-2.5 font-body font-semibold text-pg-navy hover:bg-pg-cream"
            >
              Discard
            </button>
          )}
          <button
            type="button"
            data-testid="create-quiz-save"
            onClick={handleSave}
            disabled={saving}
            className="btn-gradient rounded-xl px-6 py-2.5 font-heading text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save quiz'}
          </button>
        </div>
      </div>
    </div>
  );
};
