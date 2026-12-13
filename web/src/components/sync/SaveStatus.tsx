import { Check, CloudOff, Loader2, LogIn, type LucideIcon } from 'lucide-react';
import { useSyncStatus } from '@/sync';
import type { SyncStatus } from '@/sync/contract';
import { cn } from '@/lib/utils';

const COPY: Record<SyncStatus['state'], { text: string; icon: LucideIcon; hint: string }> = {
  saved: { text: 'All changes saved', icon: Check, hint: 'Everything is saved to your account.' },
  saving: { text: 'Saving…', icon: Loader2, hint: 'Sending your changes.' },
  offline: {
    text: 'Saved on this device',
    icon: CloudOff,
    hint: 'You are offline. Your changes are safe on this device and will be sent when the connection is back.',
  },
  paused: {
    text: 'Sign in to finish saving',
    icon: LogIn,
    hint: 'Your changes are kept on this device and will be sent after you sign in.',
  },
};

/**
 * The header's one quiet line about saving (docs/OFFLINE_SYNC.md §6.2). It
 * only ever states the save state; conflicts are shown inside the section
 * that owns the item, never here.
 */
export function SaveStatus({ className }: { className?: string }) {
  const { state } = useSyncStatus();
  const { text, icon: Icon, hint } = COPY[state] ?? COPY.saved;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="save-status"
      data-state={state}
      title={hint}
      className={cn(
        'flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-pg-text-secondary',
        className,
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn('h-4 w-4 shrink-0', state === 'saving' && 'animate-spin motion-reduce:animate-none')}
      />
      {/* On the narrowest phones the header has room for the glyph only; the
          sentence stays in the accessibility tree. */}
      <span className="min-w-0 truncate max-[399px]:sr-only">{text}</span>
    </div>
  );
}
