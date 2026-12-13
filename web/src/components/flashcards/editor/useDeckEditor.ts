import { useCallback, useEffect, useMemo, useState } from 'react';
import { useUndoableState } from '@/hooks/useUndoableState';
import { sync } from '@/sync';
import {
  acquireDeckEditorSession,
  applyPendingEdit,
  forgetDeckEditorSession,
  releaseDeckEditorSession,
  type DeckEditorSession,
  type DeckEditorSnapshot,
  type PendingEdit,
  type PendingTarget,
} from './DeckEditorSession';
import { EMPTY_EDITOR_STATE, type EditorState } from './deckEditorModel';

export interface DeckEditor {
  status: DeckEditorSnapshot['status'];
  /** The deck as shown: the undoable state with the text being typed applied on top. */
  state: EditorState;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  error: string | null;
  type: (target: PendingTarget, value: string) => void;
  /** End the typing burst (call on blur). */
  commitTyping: () => void;
  setCategory: (category: string | null) => void;
  setTags: (tags: readonly string[]) => void;
  addCard: (afterId?: string | null) => string | null;
  removeCard: (id: string) => void;
  moveCard: (id: string, delta: -1 | 1) => void;
  moveCardTo: (id: string, index: number) => void;
  shuffle: () => void;
  undo: () => void;
  redo: () => void;
  retry: () => void;
  /** Save everything and drop the draft. False when something could not be saved. */
  finish: () => Promise<boolean>;
}

interface Meta {
  status: DeckEditorSnapshot['status'];
  pending: PendingEdit | null;
  saving: boolean;
  error: string | null;
}

const INITIAL_META: Meta = { status: 'loading', pending: null, saving: false, error: null };

/**
 * Binds a `DeckEditorSession` to React.
 *
 * The editor state lives in one `useUndoableState`. Its transitions are
 * computed by the session (with the hook's own pure `undoHistory` functions)
 * and handed over whole, because the session must be able to change the
 * history atomically from outside React — when a save finishes, or when
 * another device's change is merged in — without racing a click.
 *
 * `storeVersion` is any value that changes whenever the deck or its cards
 * change in the local store (the live hooks' data); it only tells the
 * session to look again.
 */
export function useDeckEditor(deckId: string | undefined, enabled: boolean, storeVersion: unknown): DeckEditor {
  const undoable = useUndoableState<EditorState>(EMPTY_EDITOR_STATE);
  const { reset } = undoable;
  const [session, setSession] = useState<DeckEditorSession | null>(null);
  const [meta, setMeta] = useState<Meta>(INITIAL_META);

  useEffect(() => {
    if (!deckId || !enabled) return undefined;
    const current = acquireDeckEditorSession(deckId, sync);
    const mirror = () => {
      const snapshot = current.getSnapshot();
      reset(snapshot.history);
      setMeta((previous) =>
        previous.status === snapshot.status &&
        previous.pending === snapshot.pending &&
        previous.saving === snapshot.saving &&
        previous.error === snapshot.error
          ? previous
          : { status: snapshot.status, pending: snapshot.pending, saving: snapshot.saving, error: snapshot.error },
      );
    };
    mirror();
    const unsubscribe = current.subscribe(mirror);
    setSession(current);

    // A hidden or closing tab ends the typing burst so the text is saved to
    // the deck, not only to the draft.
    const flush = () => current.flushPending();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe();
      releaseDeckEditorSession(current);
      setSession((held) => (held === current ? null : held));
      setMeta(INITIAL_META);
    };
  }, [deckId, enabled, reset]);

  useEffect(() => {
    session?.notifyStoreChanged();
  }, [session, storeVersion]);

  const state = useMemo(
    () => (meta.pending ? applyPendingEdit(undoable.state, meta.pending) : undoable.state),
    [undoable.state, meta.pending],
  );

  const type = useCallback((target: PendingTarget, value: string) => session?.type(target, value), [session]);
  const commitTyping = useCallback(() => session?.flushPending(), [session]);
  const setCategory = useCallback((category: string | null) => session?.setCategory(category), [session]);
  const setTags = useCallback((tags: readonly string[]) => session?.setTags(tags), [session]);
  const addCard = useCallback((afterId?: string | null) => session?.addCard(afterId) ?? null, [session]);
  const removeCard = useCallback((id: string) => session?.removeCard(id), [session]);
  const moveCard = useCallback((id: string, delta: -1 | 1) => session?.moveCard(id, delta), [session]);
  const moveCardTo = useCallback((id: string, index: number) => session?.moveCardTo(id, index), [session]);
  const shuffle = useCallback(() => session?.shuffle(), [session]);
  const undo = useCallback(() => session?.undo(), [session]);
  const redo = useCallback(() => session?.redo(), [session]);
  const retry = useCallback(() => session?.retry(), [session]);
  const finish = useCallback(async () => {
    if (!session) return true;
    const done = await session.finish();
    if (done) forgetDeckEditorSession(session);
    return done;
  }, [session]);

  return {
    status: session ? meta.status : 'loading',
    state,
    // Text that is still being typed is undoable too: Undo ends the burst first.
    canUndo: undoable.canUndo || meta.pending !== null,
    canRedo: undoable.canRedo && meta.pending === null,
    saving: meta.saving,
    error: meta.error,
    type,
    commitTyping,
    setCategory,
    setTags,
    addCard,
    removeCard,
    moveCard,
    moveCardTo,
    shuffle,
    undo,
    redo,
    retry,
    finish,
  };
}
