import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import { sync, useOnline } from '@/sync';
import type { ConflictSection, HistoryEntry } from '@/sync/contract';
import { Modal } from '@/components/common/Modal';
import { displayValue, HISTORY_REASON_LABEL, historyTitle, relativeTime } from './conflictView';
import { OfflineNotice } from './OfflineNotice';

/** A section, one deck (the deck and its cards), or a single item. */
export type HistoryScope = ConflictSection | { deckId: string } | { entity: 'deck' | 'card' | 'quiz'; entityId: string };

export interface HistoryDialogProps {
  open: boolean;
  onClose: () => void;
  scope: HistoryScope;
}

type LoadState =
  | { status: 'idle' | 'loading' }
  | { status: 'error' }
  | { status: 'ready'; entries: HistoryEntry[] };

type RestoreState = 'restoring' | 'restored' | 'failed';

function queryFor(scope: HistoryScope): Parameters<typeof sync.conflicts.history>[0] {
  if (typeof scope === 'string') return { section: scope };
  if ('deckId' in scope) return { section: 'flashcards' };
  return { entity: scope.entity, entityId: scope.entityId };
}

function inScope(scope: HistoryScope, entry: HistoryEntry): boolean {
  if (typeof scope === 'string' || !('deckId' in scope)) return true;
  if (entry.entity === 'deck') return entry.entityId === scope.deckId;
  return entry.entity === 'card' && entry.data?.deckId === scope.deckId;
}

function summaryLines(entry: HistoryEntry): Array<{ label: string; value: string }> {
  const data = entry.data ?? {};
  if (entry.entity === 'card') {
    return [
      { label: 'Question', value: displayValue(data.question) },
      { label: 'Answer', value: displayValue(data.answer) },
    ];
  }
  if (entry.entity === 'deck') {
    return [
      { label: 'Name', value: displayValue(data.name) },
      { label: 'Category', value: displayValue(data.category) },
    ];
  }
  const questions = Array.isArray(data.questions) ? data.questions.length : 0;
  return [
    { label: 'Title', value: displayValue(data.title) },
    { label: 'Description', value: displayValue(data.description) },
    { label: 'Questions', value: String(questions) },
  ];
}

/**
 * Earlier copies: everything that lost a review, was replaced, or was deleted
 * (docs/OFFLINE_SYNC.md §6.4). The list lives on the server, so offline this
 * explains itself instead of failing.
 */
export function HistoryDialog({ open, onClose, scope }: HistoryDialogProps) {
  const online = useOnline();
  const [load, setLoad] = useState<LoadState>({ status: 'idle' });
  const [restores, setRestores] = useState<Record<string, RestoreState>>({});
  const requestRef = useRef(0);

  // Callers pass object scopes inline; key on the content so a re-render of
  // the parent does not refetch.
  const scopeKey = JSON.stringify(scope);
  const stableScope = useMemo(() => JSON.parse(scopeKey) as HistoryScope, [scopeKey]);

  const fetchEntries = useCallback(async () => {
    const request = ++requestRef.current;
    setLoad({ status: 'loading' });
    try {
      const entries = await sync.conflicts.history(queryFor(stableScope));
      if (request !== requestRef.current) return;
      setLoad({ status: 'ready', entries: entries.filter((entry) => inScope(stableScope, entry)) });
    } catch {
      if (request !== requestRef.current) return;
      setLoad({ status: 'error' });
    }
  }, [stableScope]);

  useEffect(() => {
    if (!open) {
      // Drop any answer still in flight and start clean next time.
      requestRef.current += 1;
      setLoad({ status: 'idle' });
      setRestores({});
      return;
    }
    // Also re-runs when the connection comes back while the dialog is open.
    if (online) void fetchEntries();
  }, [open, online, fetchEntries]);

  const restore = async (entry: HistoryEntry) => {
    setRestores((previous) => ({ ...previous, [entry.id]: 'restoring' }));
    try {
      await sync.conflicts.restore(entry.id);
      setRestores((previous) => ({ ...previous, [entry.id]: 'restored' }));
    } catch {
      setRestores((previous) => ({ ...previous, [entry.id]: 'failed' }));
    }
  };

  const now = Date.now();

  let body: ReactNode;
  if (!online) {
    body = <OfflineNotice feature="History" />;
  } else if (load.status === 'error') {
    body = (
      <div role="alert" data-testid="history-error" className="flex flex-col items-start gap-3">
        <p className="text-sm text-pg-text">History could not be loaded. Check your connection and try again.</p>
        <button type="button" onClick={() => void fetchEntries()} className="pg-btn pg-btn-sm pg-btn-outline">
          Try again
        </button>
      </div>
    );
  } else if (load.status !== 'ready') {
    body = (
      <p role="status" data-testid="history-loading" className="flex items-center gap-2 text-sm text-pg-text-secondary">
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
        Loading history…
      </p>
    );
  } else if (load.entries.length === 0) {
    body = (
      <p data-testid="history-empty" className="text-sm text-pg-text-secondary">
        No earlier copies yet. Copies you do not choose in a review, and items you delete, appear here.
      </p>
    );
  } else {
    body = (
      <ul className="space-y-3">
        {load.entries.map((entry) => {
          const state = restores[entry.id];
          const when = relativeTime(entry.at, now);
          const title = historyTitle(entry);
          return (
            <li
              key={entry.id}
              data-testid="history-entry"
              data-history-id={entry.id}
              className="min-w-0 rounded-2xl border-2 border-pg-border bg-pg-surface p-3"
            >
              <p className="break-words font-heading text-base font-semibold text-pg-navy">{title}</p>
              <p className="text-sm text-pg-text-secondary">
                {HISTORY_REASON_LABEL[entry.reason] ?? 'Earlier copy'}
                {entry.label ? ` · ${entry.label}` : ''}
                {when ? ` · ${when}` : ''}
              </p>
              <dl className="mt-2 space-y-1">
                {summaryLines(entry)
                  .filter((line) => line.value)
                  .map((line) => (
                    <div key={line.label} className="min-w-0 text-sm">
                      <dt className="inline font-bold text-pg-text-secondary">{line.label}: </dt>
                      <dd className="inline whitespace-pre-wrap break-words text-pg-text">{line.value}</dd>
                    </div>
                  ))}
              </dl>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="history-restore"
                  data-history-id={entry.id}
                  disabled={state === 'restoring' || state === 'restored'}
                  onClick={() => void restore(entry)}
                  aria-label={`Restore as a copy: ${title}`}
                  className="pg-btn pg-btn-sm pg-btn-outline whitespace-normal disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RotateCcw aria-hidden="true" className="h-4 w-4 shrink-0" />
                  {state === 'restored' ? 'Restored as a copy' : state === 'restoring' ? 'Restoring…' : 'Restore as a copy'}
                </button>
                {state === 'restored' && (
                  <span role="status" className="text-sm text-pg-text-secondary">
                    Added back as a new item.
                  </span>
                )}
                {state === 'failed' && (
                  <span role="alert" className="text-sm text-pg-text">
                    Could not restore this copy. Try again.
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title="History"
      description="Earlier copies of your work. Restoring one adds it back as a new item; nothing is replaced."
      size="lg"
      testId="history-dialog"
    >
      {body}
    </Modal>
  );
}
