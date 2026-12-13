import React, { useEffect, useId, useRef } from 'react';
import ReactDOM from 'react-dom';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  showCloseButton?: boolean;
  /** Max width of the panel. Defaults to `md` (the confirm-dialog size). */
  size?: 'md' | 'lg' | 'xl';
  /** Optional one-line explanation under the title; announced with the dialog. */
  description?: React.ReactNode;
  /** `data-testid` for the dialog panel. */
  testId?: string;
  /** Extra classes for the panel. */
  className?: string;
}

const SIZES: Record<NonNullable<ModalProps['size']>, string> = {
  md: 'max-w-md',
  lg: 'max-w-2xl',
  xl: 'max-w-5xl',
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// Open modals, oldest first. Only the last one reacts to Escape and Tab, so a
// dialog opened from another dialog does not close both with one key press.
const openModals: symbol[] = [];
let scrollLocks = 0;
let previousOverflow = '';

function lockScroll(): () => void {
  if (scrollLocks === 0) {
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  scrollLocks += 1;
  return () => {
    scrollLocks -= 1;
    if (scrollLocks === 0) document.body.style.overflow = previousOverflow;
  };
}

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) => !element.hasAttribute('inert') && element.getAttribute('aria-hidden') !== 'true',
  );
}

export const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  children,
  showCloseButton = true,
  size = 'md',
  description,
  testId,
  className,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;

    const token = Symbol('modal');
    openModals.push(token);
    const unlockScroll = lockScroll();
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      const preferred = panel.querySelector<HTMLElement>('[data-autofocus]');
      // The panel itself, not the first button: focusing "Close" first makes
      // a screen reader announce the button instead of the dialog's title.
      (preferred ?? panel).focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (openModals[openModals.length - 1] !== token) return;
      const current = panelRef.current;
      if (!current) return;

      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = focusableIn(current);
      if (focusable.length === 0) {
        event.preventDefault();
        current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!current.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const index = openModals.indexOf(token);
      if (index !== -1) openModals.splice(index, 1);
      unlockScroll();
      if (returnFocusTo && document.contains(returnFocusTo)) returnFocusTo.focus({ preventScroll: true });
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return ReactDOM.createPortal(
    // No close-on-backdrop: several of these dialogs hold forms, and a stray
    // click outside must not throw away what was typed.
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/40 p-2 backdrop-blur-sm sm:p-4">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        data-testid={testId}
        className={cn(
          'pg-card shadow-clay-coral flex max-h-[calc(100dvh-1rem)] w-full min-w-0 flex-col p-4 hover:!transform-none focus:outline-none sm:max-h-[calc(100dvh-2rem)] sm:p-6',
          SIZES[size],
          className,
        )}
      >
        <div className="mb-4 flex shrink-0 items-start justify-between gap-3 sm:mb-6">
          <div className="min-w-0">
            <h3 id={titleId} className="break-words font-heading text-xl font-bold text-pg-navy">
              {title}
            </h3>
            {description && (
              <p id={descriptionId} className="mt-1 text-sm text-pg-text-secondary">
                {description}
              </p>
            )}
          </div>
          {showCloseButton && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="shrink-0 rounded-lg p-2 text-pg-navy transition-colors hover:bg-pg-cream"
            >
              <X aria-hidden="true" className="h-5 w-5" />
            </button>
          )}
        </div>
        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">{children}</div>
      </div>
    </div>,
    document.getElementById('modal-root') ?? document.body,
  );
};
