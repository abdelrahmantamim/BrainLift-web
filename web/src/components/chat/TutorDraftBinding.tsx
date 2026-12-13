import { useEffect, useRef } from 'react';
import { useDraft } from '@/sync';

interface TutorDraftBindingProps {
  /** `tutor-draft:<conversationId|new>` — see `tutorDraftKey`. */
  draftKey: string;
  /** What is in the composer right now. */
  text: string;
  /** Called at most once, with a stored draft the composer should show. */
  onRestore: (stored: string) => void;
}

/**
 * Keeps the composer's text in the drafts store, so a half-typed message
 * survives switching tabs, reloading and a crash.
 *
 * Mount it with `key={draftKey}`: one instance then only ever deals with one
 * conversation's draft, while the composer itself is never remounted. The
 * composer owns the text; this only mirrors it. That keeps typing working
 * even when the drafts store is slow or unavailable (private browsing).
 */
export function TutorDraftBinding({ draftKey, text, onRestore }: TutorDraftBindingProps) {
  const { value, setValue, clear, ready } = useDraft<string>(draftKey, '');
  /** What the store holds for this key as far as we know; null until it has been read. */
  const stored = useRef<string | null>(null);
  const awaitingRestore = useRef(false);

  useEffect(() => {
    if (!ready || stored.current !== null) return;
    stored.current = typeof value === 'string' ? value : '';
    // Text typed before the store answered wins over what was stored.
    if (text === '' && stored.current !== '') {
      awaitingRestore.current = true;
      onRestore(stored.current);
    }
  }, [ready, value, text, onRestore]);

  useEffect(() => {
    // Never write before the stored draft has been read: it would be replaced by an empty composer.
    if (!ready || stored.current === null) return;
    if (awaitingRestore.current) {
      // The composer has not shown the restored text yet; `text` is still the old value.
      awaitingRestore.current = false;
      return;
    }
    if (text === stored.current) return;
    stored.current = text;
    if (text === '') clear();
    else setValue(text);
  }, [ready, text, setValue, clear]);

  return null;
}
