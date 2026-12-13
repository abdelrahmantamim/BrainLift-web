import { WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface OfflineNoticeProps {
  /** What needs the network, as the start of a sentence: "Generating flashcards", "History". */
  feature: string;
  className?: string;
}

/**
 * Compact inline note for the few things that cannot work without a
 * connection (docs/OFFLINE_SYNC.md §10). It explains, it does not alarm:
 * everything else in the app keeps working offline.
 */
export function OfflineNotice({ feature, className }: OfflineNoticeProps) {
  return (
    <p
      role="note"
      data-testid="offline-notice"
      className={cn(
        'flex min-w-0 items-start gap-2 rounded-xl border-2 border-dashed border-pg-border bg-pg-cream px-3 py-2 text-sm text-pg-text',
        className,
      )}
    >
      <WifiOff aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0">
        {feature} needs a connection. You&rsquo;re offline — everything else keeps working.
      </span>
    </p>
  );
}
