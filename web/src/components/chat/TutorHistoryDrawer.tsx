import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export const TUTOR_HISTORY_ID = 'tutor-history';

interface TutorHistoryDrawerProps {
  onClose: () => void;
  /** The burger button: clicks on it are its own business, and focus returns to it. */
  toggleRef: React.RefObject<HTMLButtonElement | null>;
  children: React.ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Conversation history as a drawer over the conversation, for when the Tutor
 * section is too narrow for a side panel. Closes on Escape and on a click
 * anywhere outside it; keeps Tab inside while open and hands focus back to
 * the burger button afterwards.
 */
export const TutorHistoryDrawer: React.FC<TutorHistoryDrawerProps> = ({ onClose, toggleRef, children }) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // The document listeners below are attached once; they reach the latest onClose through this.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const toggle = toggleRef.current;
    const panel = panelRef.current;
    closeButtonRef.current?.focus();
    return () => {
      // Only when focus would otherwise be lost: a click elsewhere has already put it where the student wants it.
      const active = document.activeElement;
      if (!active || active === document.body || panel?.contains(active)) toggle?.focus();
    };
  }, [toggleRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const focusable = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      // A dialog opened from inside the drawer (delete confirmation) manages its own focus.
      if (active instanceof HTMLElement && active.closest('[data-tutor-keep-open]')) return;
      if (!panelRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (toggleRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-tutor-keep-open]')) return;
      // A press on the backdrop lands on nothing focusable: left alone, the browser
      // would move focus to the page body right after the burger button got it back.
      if (event.type === 'mousedown' && backdropRef.current?.contains(target)) event.preventDefault();
      onCloseRef.current();
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [toggleRef]);

  return (
    <div className="absolute inset-0 z-30 flex" data-testid="tutor-history-overlay">
      <div ref={backdropRef} aria-hidden="true" data-testid="tutor-history-backdrop" className="absolute inset-0 rounded-2xl bg-black/40" />
      <div
        ref={panelRef}
        id={TUTOR_HISTORY_ID}
        role="dialog"
        aria-modal="true"
        aria-label="Conversation history"
        data-testid="tutor-history-drawer"
        className="relative flex h-full w-80 max-w-[88%] flex-col overflow-hidden rounded-2xl border-3 border-pg-navy bg-pg-surface shadow-clay-teal"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b-3 border-pg-navy bg-pg-cream p-3">
          <h2 className="font-heading text-lg font-bold text-pg-navy">Conversations</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close conversation history"
            data-testid="tutor-history-close"
            className="rounded-lg border-2 border-pg-navy p-2 text-pg-navy transition-colors hover:bg-pg-surface"
          >
            <X aria-hidden="true" className="h-5 w-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </div>
  );
};
