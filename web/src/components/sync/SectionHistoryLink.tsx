import { useState } from 'react';
import { History } from 'lucide-react';
import { cn } from '@/lib/utils';
import { HistoryDialog } from './HistoryDialog';
import type { ConflictSection } from '@/sync';

export interface SectionHistoryLinkProps {
  section: ConflictSection;
  className?: string;
}

/**
 * The standing way into a section's history: copies that were not chosen in a
 * review, and items that were deleted. It sits quietly at the foot of the
 * section so an earlier copy can be brought back at any time, not only in the
 * moment after a review.
 */
export function SectionHistoryLink({ section, className }: SectionHistoryLinkProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <p className={cn('mt-6 flex min-w-0 justify-center text-sm text-pg-text-secondary', className)}>
        <button
          type="button"
          data-testid="section-history"
          onClick={() => setOpen(true)}
          className="inline-flex min-h-[40px] min-w-0 items-center gap-2 rounded px-2 font-semibold text-pg-indigo underline underline-offset-2"
        >
          <History aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span className="min-w-0">Earlier copies and deleted items</span>
        </button>
      </p>
      <HistoryDialog open={open} onClose={() => setOpen(false)} scope={section} />
    </>
  );
}
