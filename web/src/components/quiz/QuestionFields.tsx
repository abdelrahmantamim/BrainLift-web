import React from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, Check, Plus, Trash2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { MAX_OPTIONS, MIN_OPTIONS, questionIssues, type EditorQuestion, type TextTarget } from './quizEditor';

interface QuestionFieldsProps {
  question: EditorQuestion;
  index: number;
  total: number;
  onText: (target: TextTarget, value: string) => void;
  /** Called when a text field loses focus (the edit flow ends a typing burst here). */
  onTextBlur?: (target: TextTarget) => void;
  onCorrect: (optionIndex: number) => void;
  onAddOption: () => void;
  onRemoveOption: (optionIndex: number) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
  /** Hide the remove control (a new quiz keeps at least one question row). */
  canRemove?: boolean;
  /** Flag what is missing. Off for a row nobody has typed in yet. */
  showIssues?: boolean;
}

const inputClass =
  'block w-full min-w-0 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3.5 py-2.5 text-base font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none focus:ring-0';

const iconButton =
  'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[color:var(--pg-border)] text-pg-navy transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40';

/**
 * One question of a quiz being created or edited: text, 2–6 options with the
 * correct one marked, an explanation, and the row controls. Every control is
 * always visible — nothing depends on hover.
 */
export const QuestionFields: React.FC<QuestionFieldsProps> = ({
  question,
  index,
  total,
  onText,
  onTextBlur,
  onCorrect,
  onAddOption,
  onRemoveOption,
  onMoveUp,
  onMoveDown,
  onRemove,
  canRemove = true,
  showIssues = true,
}) => {
  const issues = showIssues ? questionIssues(question) : [];
  const label = `Question ${index + 1}`;
  const groupName = `correct-${question.id}`;

  return (
    <section
      data-testid="edit-row"
      data-question-id={question.id}
      data-index={index}
      data-invalid={issues.length > 0 ? 'true' : undefined}
      aria-label={label}
      className={cn(
        'min-w-0 rounded-2xl border-3 bg-pg-surface p-4 sm:p-5',
        issues.length > 0 ? 'border-pg-yellow' : 'border-pg-navy',
      )}
    >
      <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="font-heading text-base text-pg-navy">{label}</h3>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" data-testid="row-up" onClick={onMoveUp} disabled={index === 0} aria-label={`Move ${label} up`} title="Move up" className={iconButton}>
            <ArrowUp aria-hidden="true" className="h-4 w-4" />
          </button>
          <button
            type="button"
            data-testid="row-down"
            onClick={onMoveDown}
            disabled={index >= total - 1}
            aria-label={`Move ${label} down`}
            title="Move down"
            className={iconButton}
          >
            <ArrowDown aria-hidden="true" className="h-4 w-4" />
          </button>
          {canRemove && (
            <button
              type="button"
              data-testid="row-remove"
              onClick={onRemove}
              aria-label={`Remove ${label}`}
              title="Remove question"
              className={cn(iconButton, 'text-pg-coral')}
            >
              <Trash2 aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <label className="mb-1 block text-sm font-body font-semibold text-pg-navy" htmlFor={`q-${question.id}`}>
        Question
      </label>
      <textarea
        id={`q-${question.id}`}
        data-testid="question-text-input"
        value={question.question}
        onChange={(event) => onText({ field: 'question', id: question.id }, event.target.value)}
        onBlur={() => onTextBlur?.({ field: 'question', id: question.id })}
        placeholder="Type the question"
        rows={3}
        className={cn(inputClass, 'resize-y')}
      />

      <fieldset className="mt-4 min-w-0">
        <legend className="mb-2 text-sm font-body font-semibold text-pg-navy">
          Options <span className="font-normal text-pg-text-secondary">— tick the correct answer</span>
        </legend>
        <div className="space-y-2">
          {question.options.map((option, optionIndex) => {
            const letter = String.fromCharCode(65 + optionIndex);
            const isCorrect = question.correctAnswer === optionIndex;
            return (
              <div key={optionIndex} data-testid="option-row" data-index={optionIndex} className="flex min-w-0 items-center gap-2">
                <label
                  className={cn(
                    'relative inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border-2 transition-colors',
                    isCorrect ? 'border-pg-teal bg-pg-teal text-white' : 'border-[color:var(--pg-border)] text-pg-text-secondary hover:border-pg-teal',
                  )}
                  title={isCorrect ? `Option ${letter} is the correct answer` : `Mark option ${letter} as correct`}
                >
                  <input
                    type="radio"
                    name={groupName}
                    data-testid="option-correct"
                    checked={isCorrect}
                    onChange={() => onCorrect(optionIndex)}
                    aria-label={`Option ${letter} is the correct answer`}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  />
                  {isCorrect ? <Check aria-hidden="true" className="h-5 w-5" /> : <span aria-hidden="true" className="text-sm font-heading">{letter}</span>}
                </label>
                <input
                  type="text"
                  data-testid="option-input"
                  value={option}
                  onChange={(event) => onText({ field: 'option', id: question.id, index: optionIndex }, event.target.value)}
                  onBlur={() => onTextBlur?.({ field: 'option', id: question.id, index: optionIndex })}
                  placeholder={`Option ${letter}`}
                  aria-label={`Option ${letter}`}
                  className={inputClass}
                />
                {question.options.length > MIN_OPTIONS && (
                  <button
                    type="button"
                    data-testid="option-remove"
                    onClick={() => onRemoveOption(optionIndex)}
                    aria-label={`Remove option ${letter}`}
                    title="Remove option"
                    className={iconButton}
                  >
                    <X aria-hidden="true" className="h-4 w-4" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {question.options.length < MAX_OPTIONS && (
          <button
            type="button"
            data-testid="option-add"
            onClick={onAddOption}
            className="mt-2 inline-flex items-center gap-1.5 rounded-lg border-2 border-dashed border-[color:var(--pg-border)] px-3 py-2 text-sm font-body font-semibold text-pg-navy hover:bg-pg-cream"
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
            Add option
          </button>
        )}
      </fieldset>

      <label className="mb-1 mt-4 block text-sm font-body font-semibold text-pg-navy" htmlFor={`e-${question.id}`}>
        Explanation <span className="font-normal text-pg-text-secondary">(optional)</span>
      </label>
      <textarea
        id={`e-${question.id}`}
        data-testid="question-explanation-input"
        value={question.explanation}
        onChange={(event) => onText({ field: 'explanation', id: question.id }, event.target.value)}
        onBlur={() => onTextBlur?.({ field: 'explanation', id: question.id })}
        placeholder="Why is this the correct answer?"
        rows={2}
        className={cn(inputClass, 'resize-y')}
      />

      {issues.length > 0 && (
        <p data-testid="question-invalid" role="status" className="mt-3 flex min-w-0 items-start gap-2 rounded-xl bg-pg-yellow/20 px-3 py-2 text-sm font-body text-pg-text">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0">
            Saved, but not ready to be asked yet: {issues.join(' ')}
          </span>
        </p>
      )}
    </section>
  );
};
