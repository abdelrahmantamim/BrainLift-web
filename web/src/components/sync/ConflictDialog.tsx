import { useEffect, useId, useMemo, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, CopyPlus, History, Trash2 } from 'lucide-react';
import { sync, useOnline } from '@/sync';
import type { ConflictChoice, ConflictCopy, SyncConflict } from '@/sync/contract';
import { Modal } from '@/components/common/Modal';
import { cn } from '@/lib/utils';
import {
  conflictTitle,
  copyHeading,
  entityNoun,
  fieldViews,
  QUESTION_STATUS_LABEL,
  questionOrderDiffers,
  questionRows,
  reasonSentence,
  relativeTime,
  type FieldView,
  type QuestionRow,
} from './conflictView';

export interface ConflictDialogProps {
  open: boolean;
  onClose: () => void;
  /** Open conflicts in scope, from `useConflicts`. */
  conflicts: SyncConflict[];
  /** Opens the history dialog (the banner swaps this dialog for it). */
  onOpenHistory: () => void;
}

interface ResolvedNote {
  keptAll: boolean;
}

function DifferentTag({ children }: { children: string }) {
  return (
    <span className="inline-flex shrink-0 items-center rounded-full border-2 border-pg-navy bg-pg-yellow px-2 py-0.5 text-[0.7rem] font-bold uppercase tracking-wide text-[#1A2B4A]">
      {children}
    </span>
  );
}

function FieldBlock({ field }: { field: FieldView }) {
  return (
    <div
      data-testid="conflict-field"
      data-field={field.key}
      data-differs={field.differs ? 'true' : 'false'}
      className={cn(
        'min-w-0 rounded-xl border-2 px-3 py-2',
        field.differs ? 'border-pg-coral bg-pg-cream' : 'border-dashed border-pg-border',
      )}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-xs font-bold uppercase tracking-wide text-pg-text-secondary">{field.label}</span>
        {field.differs && <DifferentTag>Different</DifferentTag>}
      </div>
      {field.value ? (
        <p className="whitespace-pre-wrap break-words text-sm text-pg-text">{field.value}</p>
      ) : (
        <p className="text-sm italic text-pg-text-secondary">Empty</p>
      )}
    </div>
  );
}

function QuestionItem({ row }: { row: QuestionRow }) {
  const label = QUESTION_STATUS_LABEL[row.status];
  const removed = row.status === 'removed';
  const options = Array.isArray(row.question.options) ? row.question.options : [];
  return (
    <li
      data-testid="conflict-question"
      data-status={row.status}
      className={cn(
        'min-w-0 rounded-xl border-2 px-3 py-2',
        row.status === 'same' ? 'border-dashed border-pg-border' : 'border-pg-coral bg-pg-cream',
      )}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-xs font-bold uppercase tracking-wide text-pg-text-secondary">
          {row.number === null ? 'Not in this copy' : `Question ${row.number}`}
        </span>
        {label && <DifferentTag>{label}</DifferentTag>}
      </div>
      <p className={cn('whitespace-pre-wrap break-words text-sm font-semibold text-pg-text', removed && 'line-through')}>
        {row.question.question || <span className="italic text-pg-text-secondary">Empty</span>}
      </p>
      {!removed && options.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {options.map((option, index) => {
            const correct = index === row.question.correctAnswer;
            return (
              <li key={index} className="flex min-w-0 items-start gap-1.5 text-sm text-pg-text">
                {correct ? (
                  <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                ) : (
                  <span aria-hidden="true" className="mt-0.5 inline-block h-4 w-4 shrink-0" />
                )}
                <span className={cn('min-w-0 break-words', correct && 'font-bold')}>
                  {option}
                  {correct && <span className="font-normal text-pg-text-secondary"> (correct answer)</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {!removed && row.question.explanation && (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-xs text-pg-text-secondary">{row.question.explanation}</p>
      )}
    </li>
  );
}

function QuestionList({ conflict, copy }: { conflict: SyncConflict; copy: ConflictCopy }) {
  const rows = useMemo(() => questionRows(conflict, copy), [conflict, copy]);
  const [showAll, setShowAll] = useState(false);
  const differing = rows.filter((row) => row.status !== 'same');
  const total = rows.filter((row) => row.number !== null).length;
  const reordered = questionOrderDiffers(conflict, copy);
  const visible = showAll ? rows : differing;

  return (
    <div className="min-w-0" data-testid="conflict-questions">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-xs font-bold uppercase tracking-wide text-pg-text-secondary">
          {total} {total === 1 ? 'question' : 'questions'}
          {differing.length > 0 ? ` · ${differing.length} different` : ' · all the same'}
        </span>
        {rows.length > differing.length && (
          <button
            type="button"
            onClick={() => setShowAll((value) => !value)}
            aria-expanded={showAll}
            className="rounded text-xs font-bold text-pg-indigo underline underline-offset-2"
          >
            {showAll ? 'Show only differences' : 'Show all questions'}
          </button>
        )}
      </div>
      {reordered && <p className="mb-1.5 text-xs text-pg-text-secondary">The questions are in a different order in this copy.</p>}
      {visible.length > 0 && (
        <ul className="space-y-2">
          {visible.map((row) => (
            <QuestionItem key={row.key} row={row} />
          ))}
        </ul>
      )}
    </div>
  );
}

function CopyPanel({
  conflict,
  copy,
  busy,
  now,
  onKeep,
}: {
  conflict: SyncConflict;
  copy: ConflictCopy;
  busy: boolean;
  now: number;
  onKeep: (copy: ConflictCopy) => void;
}) {
  const headingId = useId();
  const fields = useMemo(() => fieldViews(conflict, copy), [conflict, copy]);
  const heading = copyHeading(copy);
  const when = relativeTime(copy.at, now);
  const noun = entityNoun(conflict.entity);

  return (
    <section
      aria-labelledby={headingId}
      data-testid="conflict-copy"
      data-copy-id={copy.id}
      data-deleted={copy.deleted ? 'true' : 'false'}
      className="flex min-w-0 flex-col gap-3 rounded-2xl border-2 border-pg-border bg-pg-surface p-3"
    >
      <header className="min-w-0">
        <h4 id={headingId} className="break-words font-heading text-base font-semibold text-pg-navy">
          {heading}
          {when && <span className="font-body text-sm font-normal text-pg-text-secondary"> · {when}</span>}
        </h4>
        {copy.deleted && (
          <p className="mt-1 flex items-start gap-1.5 text-sm text-pg-text">
            <Trash2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span>This copy deletes the {noun}. Its last content is shown below.</span>
          </p>
        )}
      </header>

      <div className={cn('flex min-w-0 flex-1 flex-col gap-2', copy.deleted && 'opacity-80')}>
        {fields.map((field) => (
          <FieldBlock key={field.key} field={field} />
        ))}
        {conflict.entity === 'quiz' && <QuestionList conflict={conflict} copy={copy} />}
      </div>

      <button
        type="button"
        data-testid="conflict-keep"
        data-copy-id={copy.id}
        disabled={busy}
        onClick={() => onKeep(copy)}
        aria-label={copy.deleted ? `Keep it deleted: ${heading}` : `Keep this one: ${heading}`}
        className="pg-btn pg-btn-sm pg-btn-yellow w-full justify-center whitespace-normal disabled:cursor-not-allowed disabled:opacity-60"
      >
        {copy.deleted ? 'Keep it deleted' : 'Keep this one'}
      </button>
    </section>
  );
}

/**
 * Side-by-side comparison of every copy of a conflicted item
 * (docs/OFFLINE_SYNC.md §6.2–6.3). Resolving is a queued operation, so this
 * works the same offline.
 */
export function ConflictDialog({ open, onClose, conflicts, onOpenHistory }: ConflictDialogProps) {
  const online = useOnline();
  // Resolved here but possibly not yet gone from the store: step past them
  // straight away instead of showing an item the student has already decided.
  const [resolvedIds, setResolvedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<ResolvedNote | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setResolvedIds(new Set());
    setIndex(0);
    setError(null);
    setNote(null);
    setNow(Date.now());
  }, [open]);

  const remaining = useMemo(() => conflicts.filter((conflict) => !resolvedIds.has(conflict.id)), [conflicts, resolvedIds]);
  const position = Math.min(index, Math.max(remaining.length - 1, 0));
  const conflict: SyncConflict | undefined = remaining[position];

  const resolve = async (target: SyncConflict, choice: ConflictChoice) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.conflicts.resolve(target.id, choice);
      setResolvedIds((previous) => new Set(previous).add(target.id));
      setNote({ keptAll: choice.keep === 'all' });
    } catch {
      setError('Your choice could not be saved on this device. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const noteLine = note && (
    <p
      role="status"
      data-testid="conflict-resolved-note"
      className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border-2 border-pg-border bg-pg-cream px-3 py-2 text-sm text-pg-text"
    >
      <Check aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className="min-w-0">
        {note.keptAll ? 'Every copy was kept as its own item.' : 'Done. The other copies are in history.'}
        {!online && ' Your choice will be sent when you are back online.'}
      </span>
      <button
        type="button"
        data-testid="conflict-history-link"
        onClick={onOpenHistory}
        className="inline-flex items-center gap-1 rounded font-bold text-pg-indigo underline underline-offset-2"
      >
        <History aria-hidden="true" className="h-4 w-4" />
        View history
      </button>
    </p>
  );

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title="Review changes"
      description="Nothing was lost. Compare the copies and choose which to keep."
      size="xl"
      testId="conflict-dialog"
    >
      {noteLine}

      {!conflict ? (
        <div data-testid="conflict-done" className="flex flex-col items-start gap-3 py-2">
          <p className="text-sm text-pg-text">Nothing left to review.</p>
          <button type="button" onClick={onClose} data-autofocus className="pg-btn pg-btn-sm pg-btn-yellow">
            Close
          </button>
        </div>
      ) : (
        <div data-testid="conflict-item" data-conflict-id={conflict.id} data-entity={conflict.entity} className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="break-words font-heading text-lg font-semibold text-pg-navy">{conflictTitle(conflict)}</p>
              <p className="text-sm text-pg-text-secondary">{reasonSentence(conflict)}</p>
            </div>
            {remaining.length > 1 && (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="Previous item"
                  data-testid="conflict-prev"
                  disabled={position === 0}
                  onClick={() => setIndex(position - 1)}
                  className="rounded-lg border-2 border-pg-border p-1.5 text-pg-navy hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronLeft aria-hidden="true" className="h-4 w-4" />
                </button>
                <span data-testid="conflict-position" aria-live="polite" className="px-1 text-sm font-semibold text-pg-text">
                  {position + 1} of {remaining.length}
                </span>
                <button
                  type="button"
                  aria-label="Next item"
                  data-testid="conflict-next"
                  disabled={position >= remaining.length - 1}
                  onClick={() => setIndex(position + 1)}
                  className="rounded-lg border-2 border-pg-border p-1.5 text-pg-navy hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight aria-hidden="true" className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>

          {/* Columns as wide as they fit: three copies side by side on a
              desktop, one per row on a phone, with no breakpoint to maintain. */}
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))' }}
          >
            {conflict.copies.map((copy) => (
              <CopyPanel
                key={copy.id}
                conflict={conflict}
                copy={copy}
                busy={busy}
                now={now}
                onKeep={(chosen) => void resolve(conflict, { keep: chosen.id })}
              />
            ))}
          </div>

          {error && (
            <p role="alert" data-testid="conflict-error" className="mt-3 rounded-xl border-2 border-red-500 px-3 py-2 text-sm text-pg-text">
              {error}
            </p>
          )}

          <div className="mt-4 flex flex-col gap-2 border-t-2 border-dashed border-pg-border pt-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 text-sm text-pg-text-secondary">
              Not sure? Keep the current version and add every other copy next to it as a separate {entityNoun(conflict.entity)}.
            </p>
            <button
              type="button"
              data-testid="conflict-keep-all"
              disabled={busy}
              onClick={() => void resolve(conflict, { keep: 'all' })}
              className="pg-btn pg-btn-sm pg-btn-outline shrink-0 justify-center whitespace-normal disabled:cursor-not-allowed disabled:opacity-60"
            >
              <CopyPlus aria-hidden="true" className="h-4 w-4 shrink-0" />
              Keep all as separate copies
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
