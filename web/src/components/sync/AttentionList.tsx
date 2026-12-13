import { useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { dismissAttentionItem, useAttentionItems } from '@/sync';

const KIND_LABEL: Record<string, string> = {
  put: 'New item',
  patch: 'Edit',
  delete: 'Delete',
  review: 'Card rating',
  flashcard_session: 'Study session',
  quiz_attempt: 'Quiz result',
  resolve: 'Review choice',
};

const ENTITY_LABEL: Record<string, string> = { deck: 'deck', card: 'card', quiz: 'quiz' };

/**
 * The changes the server permanently refused, one row each
 * (docs/OFFLINE_SYNC.md §4.2, "attention"). They stay on this device until
 * the student dismisses them; nothing is removed on its own.
 */
export function AttentionList() {
  const items = useAttentionItems();
  const [busy, setBusy] = useState<string | null>(null);

  if (items.length === 0) return null;

  const dismiss = async (id: string) => {
    setBusy(id);
    try {
      await dismissAttentionItem(id);
    } finally {
      setBusy(null);
    }
  };

  return (
    <ul data-testid="attention-list" className="mt-2 space-y-2">
      {items.map((item) => {
        const what = [KIND_LABEL[item.kind] ?? 'Change', item.entity ? `(${ENTITY_LABEL[item.entity] ?? item.entity})` : null]
          .filter(Boolean)
          .join(' ');
        return (
          <li
            key={item.id}
            data-testid="attention-item"
            data-attention-id={item.id}
            className="flex min-w-0 flex-col gap-1 rounded-xl border-2 border-pg-border bg-pg-cream px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
          >
            <div className="min-w-0">
              <p className="break-words text-sm font-semibold text-pg-text">
                {what}: <span className="font-normal">{item.message}</span>
              </p>
              <p className="text-xs text-pg-text-secondary">{formatDistanceToNow(new Date(item.at), { addSuffix: true })}</p>
            </div>
            <button
              type="button"
              data-testid="attention-dismiss"
              disabled={busy === item.id}
              onClick={() => void dismiss(item.id)}
              className="shrink-0 self-start rounded text-sm font-bold text-pg-indigo underline underline-offset-2 disabled:opacity-60 sm:self-auto"
            >
              Dismiss
            </button>
          </li>
        );
      })}
    </ul>
  );
}
