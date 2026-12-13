import React, { useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface DialogProps {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  testId?: string;
  /** Tailwind max-width class for the panel. */
  widthClassName?: string;
  shadowClassName?: string;
}

/** The small modal the flashcard screens share (rename, delete, import, create options). */
export function Dialog({
  title,
  onClose,
  children,
  testId,
  widthClassName = 'max-w-md',
  shadowClassName = 'shadow-clay-coral',
}: DialogProps) {
  const titleId = useId();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // In the body, not in the page: the page sits in its own stacking layer
  // under the app header, and a dialog has to cover both.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        className={cn(
          'max-h-[90vh] w-full min-w-0 overflow-y-auto rounded-2xl border-3 border-pg-navy bg-pg-surface p-5 sm:p-6',
          widthClassName,
          shadowClassName,
        )}
      >
        <div className="mb-4 flex min-w-0 items-start justify-between gap-3">
          <h2 id={titleId} className="min-w-0 break-words font-heading text-xl text-pg-navy">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-pg-text transition-colors hover:bg-pg-cream"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
