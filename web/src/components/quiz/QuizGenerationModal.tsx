import React, { useEffect, useState } from 'react';
import { FileText, Loader2, NotebookPen, Sparkles } from 'lucide-react';
import toast from 'react-hot-toast';
import { cn } from '@/lib/utils';
import { Modal } from '@/components/common/Modal';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { quizService } from '@/services/quiz.service';
import { fileService } from '@/services/file.service';
import { sync, useOnline } from '@/sync';
import type { Quiz } from '@/sync';
import { checkAndGate, invalidateCache } from '@/utils/limits';
import { DIFFICULTY_CONFIG, isQuizDifficulty } from '@/types/quiz.types';
import type { GeneratedQuiz, QuizDifficulty, QuizGenerationMode } from '@/types/quiz.types';
import {
  MAX_QUESTIONS,
  MIN_QUESTIONS,
  buildGenerationParams,
  generationErrorMessage,
  initialGenerationForm,
  validateGeneration,
  type GenerationErrors,
  type GenerationForm,
} from './quizGeneration';

interface QuizGenerationModalProps {
  isOpen: boolean;
  onClose: () => void;
  preselectedFileId?: string | null;
  defaultMode?: QuizGenerationMode;
  onCreated?: (quiz: Quiz) => void;
}

const MODES: Array<{ id: QuizGenerationMode; label: string; hint: string; icon: typeof Sparkles }> = [
  { id: 'topic', label: 'From a topic', hint: 'Any subject you name', icon: Sparkles },
  { id: 'files', label: 'From files', hint: 'Your uploaded documents', icon: FileText },
  { id: 'notes', label: 'From notes', hint: 'Text you paste in', icon: NotebookPen },
];

const fieldClass =
  'block w-full min-w-0 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3.5 py-2.5 text-base font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none focus:ring-0';

export const QuizGenerationModal: React.FC<QuizGenerationModalProps> = ({ isOpen, onClose, preselectedFileId, defaultMode, onCreated }) => {
  const online = useOnline();
  const [mode, setMode] = useState<QuizGenerationMode>(preselectedFileId ? 'files' : (defaultMode ?? 'topic'));
  const [form, setForm] = useState<GenerationForm>(() => initialGenerationForm(preselectedFileId));
  const [errors, setErrors] = useState<GenerationErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [files, setFiles] = useState<Array<{ id: string; name: string }> | null>(null);
  const [filesFailed, setFilesFailed] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);

  // Each opening starts from the mode it was opened for; a file passed from
  // the Files page arrives already ticked.
  useEffect(() => {
    if (!isOpen) return;
    setMode(preselectedFileId ? 'files' : (defaultMode ?? 'topic'));
    setForm(initialGenerationForm(preselectedFileId));
    setErrors({});
    setFailure(null);
  }, [isOpen, preselectedFileId, defaultMode]);

  const needsFiles = isOpen && mode === 'files' && files === null && online;
  useEffect(() => {
    if (!needsFiles) return;
    let cancelled = false;
    setFilesFailed(false);
    fileService
      .getFiles()
      .then((userFiles) => {
        if (!cancelled) setFiles(userFiles.map((f) => ({ id: f.id, name: f.fileName })));
      })
      .catch(() => {
        if (!cancelled) setFilesFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsFiles]);

  const update = <K extends keyof GenerationForm>(key: K, value: GenerationForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => (key in current ? { ...current, [key]: undefined } : current));
  };

  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (isGenerating || !online) return;
    const found = validateGeneration(mode, form);
    setErrors(found);
    if (Object.values(found).some(Boolean)) return;
    setFailure(null);

    if (!(await checkAndGate('quiz', 'quiz_generation'))) return;

    setIsGenerating(true);
    try {
      const generated: GeneratedQuiz = await quizService.generateQuiz(buildGenerationParams(mode, form));
      const questions = (generated?.questions ?? [])
        .filter((q) => q && typeof q.question === 'string' && Array.isArray(q.options))
        .map((q) => ({
          question: q.question,
          options: q.options.map((option) => String(option)),
          correctAnswer: Number.isInteger(q.correctAnswer) ? q.correctAnswer : 0,
          ...(q.explanation ? { explanation: String(q.explanation) } : {}),
        }));
      if (questions.length === 0) {
        setFailure("The AI didn't produce a usable quiz this time. Nothing was saved — please try again.");
        return;
      }
      // The server only generates. This is the single place the quiz is
      // saved, through the same local-first path as a hand-made one.
      const quiz = await sync.quizzes.create({
        title: generated.title?.trim() || 'Untitled quiz',
        description: generated.description ?? null,
        questions,
        tags: Array.isArray(generated.tags) ? generated.tags : [],
        category: generated.category ?? null,
        difficulty: isQuizDifficulty(generated.difficulty) ? generated.difficulty : form.difficulty,
      });
      invalidateCache();
      toast.success('Quiz generated!');
      onCreated?.(quiz);
      onClose();
    } catch (error) {
      setFailure(generationErrorMessage(error));
    } finally {
      setIsGenerating(false);
    }
  };

  const toggleFile = (id: string, checked: boolean) => {
    update('fileIds', checked ? [...form.fileIds.filter((f) => f !== id), id] : form.fileIds.filter((f) => f !== id));
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!isGenerating) onClose();
      }}
      title="Generate a quiz with AI"
      size="lg"
      testId="quiz-generate-modal"
    >
      <form onSubmit={handleSubmit} noValidate className="min-w-0 space-y-5">
        <div>
          <p className="mb-2 text-sm font-heading text-pg-navy">Make it from</p>
          <div role="radiogroup" aria-label="What to generate the quiz from" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {MODES.map(({ id, label, hint, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={mode === id}
                data-testid={`generate-mode-${id}`}
                onClick={() => {
                  setMode(id);
                  setFailure(null);
                }}
                className={cn(
                  'flex min-w-0 items-center gap-3 rounded-xl border-2 p-3 text-left transition-colors sm:flex-col sm:items-start sm:gap-1',
                  mode === id ? 'border-pg-indigo bg-pg-indigo/15' : 'border-[color:var(--pg-border)] hover:bg-pg-cream',
                )}
              >
                <Icon aria-hidden="true" className={cn('h-5 w-5 shrink-0', mode === id ? 'text-pg-indigo' : 'text-pg-navy')} />
                <span className="min-w-0">
                  <span className="block font-heading text-sm text-pg-navy">{label}</span>
                  <span className="block text-xs font-body text-pg-text-secondary">{hint}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        {mode === 'topic' && (
          <div>
            <label htmlFor="generate-topic" className="mb-1 block text-sm font-heading text-pg-navy">
              Topic
            </label>
            <input
              id="generate-topic"
              data-testid="generate-topic-input"
              data-autofocus
              value={form.topic}
              onChange={(event) => update('topic', event.target.value)}
              placeholder="e.g. Photosynthesis, World War II, Python lists"
              maxLength={500}
              aria-invalid={Boolean(errors.topic)}
              className={cn(fieldClass, errors.topic && 'border-red-500')}
            />
            {errors.topic && <p role="alert" className="mt-1 text-sm font-body text-pg-coral">{errors.topic}</p>}
          </div>
        )}

        {mode === 'files' && (
          <div>
            <p className="mb-1 text-sm font-heading text-pg-navy">Files</p>
            {!online && files === null ? (
              <p className="py-3 text-sm font-body text-pg-text-secondary">Your files will be listed here when you are back online.</p>
            ) : filesFailed ? (
              <div className="flex flex-wrap items-center gap-3 py-3">
                <p className="text-sm font-body text-pg-text-secondary">We couldn&rsquo;t load your files.</p>
                <button type="button" onClick={() => setFiles(null)} className="rounded-lg border-2 border-[color:var(--pg-border)] px-3 py-1.5 text-sm font-body font-semibold text-pg-navy hover:bg-pg-cream">
                  Try again
                </button>
              </div>
            ) : files === null ? (
              <div className="flex items-center gap-2 py-3 text-sm font-body text-pg-text-secondary">
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                Loading your files…
              </div>
            ) : files.length === 0 ? (
              <p className="py-3 text-sm font-body text-pg-text-secondary">You have not uploaded any files yet.</p>
            ) : (
              <div className="max-h-48 space-y-2 overflow-y-auto pr-1">
                {files.map((file) => (
                  <label key={file.id} className="flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border-2 border-[color:var(--pg-border)] p-3 hover:bg-pg-cream">
                    <input
                      type="checkbox"
                      checked={form.fileIds.includes(file.id)}
                      onChange={(event) => toggleFile(file.id, event.target.checked)}
                      className="h-4 w-4 shrink-0 rounded"
                    />
                    <span className="min-w-0 flex-1 truncate font-body text-pg-text" title={file.name}>
                      {file.name}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {errors.fileIds && <p role="alert" className="mt-1 text-sm font-body text-pg-coral">{errors.fileIds}</p>}
          </div>
        )}

        {mode === 'notes' && (
          <div>
            <label htmlFor="generate-notes" className="mb-1 block text-sm font-heading text-pg-navy">
              Your notes
            </label>
            <textarea
              id="generate-notes"
              data-testid="generate-notes-input"
              data-autofocus
              value={form.notes}
              onChange={(event) => update('notes', event.target.value)}
              placeholder="Paste or type the notes you want to be quizzed on"
              rows={8}
              aria-invalid={Boolean(errors.notes)}
              className={cn(fieldClass, 'resize-y', errors.notes && 'border-red-500')}
            />
            <div className="mt-1 flex flex-wrap justify-between gap-2 text-sm font-body">
              {errors.notes ? <p role="alert" className="text-pg-coral">{errors.notes}</p> : <span />}
              <span className="text-pg-text-secondary">{form.notes.length.toLocaleString()} characters</span>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="generate-count" className="mb-1 block text-sm font-heading text-pg-navy">
              Number of questions
            </label>
            <input
              id="generate-count"
              data-testid="generate-count-input"
              type="number"
              inputMode="numeric"
              min={MIN_QUESTIONS}
              max={MAX_QUESTIONS}
              value={form.questionCount}
              onChange={(event) => update('questionCount', event.target.value)}
              aria-invalid={Boolean(errors.questionCount)}
              className={cn(fieldClass, errors.questionCount && 'border-red-500')}
            />
            {errors.questionCount ? (
              <p role="alert" className="mt-1 text-sm font-body text-pg-coral">{errors.questionCount}</p>
            ) : (
              <p className="mt-1 text-sm font-body text-pg-text-secondary">
                Between {MIN_QUESTIONS} and {MAX_QUESTIONS}
              </p>
            )}
          </div>
          <fieldset className="min-w-0">
            <legend className="mb-1 block text-sm font-heading text-pg-navy">Difficulty</legend>
            <div className="grid grid-cols-3 gap-2">
              {(Object.keys(DIFFICULTY_CONFIG) as QuizDifficulty[]).map((level) => (
                <label key={level} className="min-w-0">
                  <input
                    type="radio"
                    name="generate-difficulty"
                    value={level}
                    checked={form.difficulty === level}
                    onChange={() => update('difficulty', level)}
                    className="peer sr-only"
                  />
                  <span
                    className={cn(
                      'block cursor-pointer truncate rounded-xl border-2 px-2 py-2.5 text-center text-sm font-heading text-pg-navy transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-pg-indigo',
                      form.difficulty === level ? 'border-pg-indigo bg-pg-indigo/15' : 'border-[color:var(--pg-border)] hover:bg-pg-cream',
                    )}
                  >
                    {DIFFICULTY_CONFIG[level].label}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>

        <div>
          <label htmlFor="generate-instructions" className="mb-1 block text-sm font-heading text-pg-navy">
            Anything to focus on? <span className="font-body font-normal text-pg-text-secondary">(optional)</span>
          </label>
          <textarea
            id="generate-instructions"
            value={form.instructions}
            onChange={(event) => update('instructions', event.target.value)}
            placeholder="e.g. focus on chapter 3, include definitions"
            rows={2}
            maxLength={2000}
            className={cn(fieldClass, 'resize-y')}
          />
        </div>

        {!online && <OfflineNotice feature="Generating a quiz" />}

        {failure && (
          <p role="alert" data-testid="generate-error" className="rounded-xl border-2 border-pg-coral bg-pg-coral/10 px-3 py-2 text-sm font-body text-pg-text">
            {failure}
          </p>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={isGenerating}
            className="rounded-xl border-2 border-pg-navy px-4 py-2.5 font-body font-semibold text-pg-navy transition-colors hover:bg-pg-cream disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="generate-submit"
            disabled={isGenerating || !online}
            className="btn-gradient flex items-center justify-center gap-2 rounded-xl px-6 py-2.5 font-heading text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isGenerating ? (
              <>
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                Generating…
              </>
            ) : (
              <>
                <Sparkles aria-hidden="true" className="h-4 w-4" />
                Generate quiz
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
};
