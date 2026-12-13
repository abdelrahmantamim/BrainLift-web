import { useId, useState } from 'react';
import { AlertCircle, GitCompareArrows } from 'lucide-react';
import { useConflicts, useSyncStatus } from '@/sync';
import { cn } from '@/lib/utils';
import { ConflictDialog } from './ConflictDialog';
import { HistoryDialog } from './HistoryDialog';
import { AttentionList } from './AttentionList';
import { bannerSentence } from './conflictView';

export type ConflictScope = 'flashcards' | 'quizzes' | { deckId: string };

export interface ConflictBannerProps {
  scope: ConflictScope;
  className?: string;
}

/**
 * The "to review" notice for a section (docs/OFFLINE_SYNC.md §6.2). Mount it
 * at the top of the Flashcards page, inside a deck, or on the Quizzes page;
 * it renders nothing while there is nothing to review, and owns the
 * comparison and history dialogs itself.
 *
 * It also carries the one line about changes the server permanently refused
 * (`needsAttention`), so that count is never invisible.
 */
export function ConflictBanner({ scope, className }: ConflictBannerProps) {
  const conflicts = useConflicts(scope);
  const { needsAttention } = useSyncStatus();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [attentionOpen, setAttentionOpen] = useState(false);
  const attentionId = useId();

  const count = conflicts.length;
  const attention = Math.max(0, needsAttention || 0);

  const visible = count > 0 || attention > 0;

  // One stable tree: the dialogs keep their place (and their state) when the
  // last conflict is resolved and the banner itself has nothing left to say,
  // so the "copies are in history" line and the history list stay reachable.
  return (
    <>
      {visible && (
        <section
          aria-label="Changes to review"
          data-testid="conflict-banner"
          data-count={count}
          data-attention={attention}
          className={cn(
            'mb-4 min-w-0 rounded-2xl border-2 border-pg-border bg-pg-surface px-3 py-3 text-pg-text sm:px-4',
            className,
          )}
        >
          {count > 0 && (
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="flex min-w-0 items-start gap-2.5">
                <GitCompareArrows aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-pg-navy" />
                <div className="min-w-0">
                  <p className="font-heading text-base font-semibold text-pg-navy" data-testid="conflict-count">
                    {count} to review
                  </p>
                  <p className="text-sm text-pg-text-secondary">{bannerSentence(conflicts)}</p>
                </div>
              </div>
              <button
                type="button"
                data-testid="conflict-review"
                onClick={() => setReviewOpen(true)}
                className="pg-btn pg-btn-sm pg-btn-yellow shrink-0 justify-center"
              >
                Review
              </button>
            </div>
          )}

          {attention > 0 && (
            <div
              data-testid="attention-notice"
              data-count={attention}
              className={cn('min-w-0', count > 0 && 'mt-3 border-t-2 border-dashed border-pg-border pt-3')}
            >
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <p className="flex min-w-0 items-start gap-2.5 text-sm font-semibold text-pg-text">
                  <AlertCircle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-pg-navy" />
                  <span className="min-w-0">
                    {attention} {attention === 1 ? "change couldn't" : "changes couldn't"} be saved
                  </span>
                </p>
                <button
                  type="button"
                  data-testid="attention-toggle"
                  aria-expanded={attentionOpen}
                  aria-controls={attentionId}
                  onClick={() => setAttentionOpen((value) => !value)}
                  className="shrink-0 self-start rounded text-sm font-bold text-pg-indigo underline underline-offset-2 sm:self-auto"
                >
                  {attentionOpen ? 'Hide details' : 'What happened?'}
                </button>
              </div>
              <div id={attentionId} hidden={!attentionOpen} data-testid="attention-details" className="mt-2 text-sm text-pg-text-secondary">
                <p>
                  The server would not accept {attention === 1 ? 'this change' : 'these changes'}, so{' '}
                  {attention === 1 ? 'it was' : 'they were'} not added to your account. {attention === 1 ? 'It is' : 'They are'} still
                  kept on this device, and the rest of your work is saved as usual.
                </p>
                <p className="mt-1">
                  This usually means the item was removed or no longer belongs to this account. If it keeps happening, contact
                  support and mention when it started.
                </p>
                {/* Mounted only while open: the list reads its own data. */}
                {attentionOpen && <AttentionList />}
              </div>
            </div>
          )}
        </section>
      )}
      <ConflictDialog
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        conflicts={conflicts}
        onOpenHistory={() => setHistoryOpen(true)}
      />
      <HistoryDialog open={historyOpen} onClose={() => setHistoryOpen(false)} scope={scope} />
    </>
  );
}
