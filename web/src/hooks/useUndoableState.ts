import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface UndoHistory<T> {
  past: T[];
  present: T;
  future: T[];
}

export interface UseUndoableStateOptions<T> {
  /** Maximum number of undo steps kept. Older steps are dropped from the far end. */
  limit?: number;
  /** Called after every change with the complete history, e.g. to persist it as a draft. */
  onHistoryChange?: (history: UndoHistory<T>) => void;
  /** Two states that are equal do not create an undo step. Defaults to `Object.is`. */
  isEqual?: (a: T, b: T) => boolean;
}

export interface UndoableState<T> {
  state: T;
  /** Record a new state as one undo step. Clears the redo stack. */
  set: (next: T | ((previous: T) => T)) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  /** Replace everything (e.g. restoring a persisted history, or loading a different item). */
  reset: (next: T | UndoHistory<T>) => void;
  history: UndoHistory<T>;
}

const DEFAULT_LIMIT = 200;

function isHistory<T>(value: T | UndoHistory<T>): value is UndoHistory<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as UndoHistory<T>).past) &&
    Array.isArray((value as UndoHistory<T>).future) &&
    'present' in (value as object)
  );
}

/** Pure transitions, exported so they can be tested (and fuzzed) without React. */
export const undoHistory = {
  create<T>(present: T): UndoHistory<T> {
    return { past: [], present, future: [] };
  },
  set<T>(history: UndoHistory<T>, next: T, limit = DEFAULT_LIMIT, isEqual: (a: T, b: T) => boolean = Object.is): UndoHistory<T> {
    if (isEqual(history.present, next)) return history;
    const past = [...history.past, history.present];
    return { past: past.length > limit ? past.slice(past.length - limit) : past, present: next, future: [] };
  },
  undo<T>(history: UndoHistory<T>): UndoHistory<T> {
    if (history.past.length === 0) return history;
    const previous = history.past[history.past.length - 1];
    return { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future] };
  },
  redo<T>(history: UndoHistory<T>): UndoHistory<T> {
    if (history.future.length === 0) return history;
    const [next, ...rest] = history.future;
    return { past: [...history.past, history.present], present: next, future: rest };
  },
};

/**
 * `useState` with undo and redo.
 *
 * Every step is a complete snapshot of the state, so undo is exact by
 * construction: it cannot partially apply, and it does not depend on being
 * able to invert an operation. Treat the state as immutable — always pass a
 * new value to `set`.
 *
 * All transitions go through a functional `setState`, so calls made in the
 * same tick (a fast double click on Undo, or an edit immediately followed by
 * Undo) are applied in order and none is lost.
 */
export function useUndoableState<T>(initial: T | UndoHistory<T> | (() => T | UndoHistory<T>), options: UseUndoableStateOptions<T> = {}): UndoableState<T> {
  const { limit = DEFAULT_LIMIT, onHistoryChange, isEqual = Object.is } = options;

  const [history, setHistory] = useState<UndoHistory<T>>(() => {
    const value = typeof initial === 'function' ? (initial as () => T | UndoHistory<T>)() : initial;
    return isHistory(value) ? value : undoHistory.create(value);
  });

  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const set = useCallback(
    (next: T | ((previous: T) => T)) => {
      setHistory((current) => {
        const value = typeof next === 'function' ? (next as (previous: T) => T)(current.present) : next;
        return undoHistory.set(current, value, limit, isEqualRef.current);
      });
    },
    [limit],
  );

  const undo = useCallback(() => setHistory((current) => undoHistory.undo(current)), []);
  const redo = useCallback(() => setHistory((current) => undoHistory.redo(current)), []);
  const reset = useCallback((next: T | UndoHistory<T>) => {
    setHistory(isHistory(next) ? next : undoHistory.create(next));
  }, []);

  const onHistoryChangeRef = useRef(onHistoryChange);
  onHistoryChangeRef.current = onHistoryChange;
  // Compared by identity rather than with a "first render" flag: StrictMode
  // runs effects twice on mount, and a flag would then report the untouched
  // initial history as a change (and a caller persisting it could overwrite a
  // saved draft before it has been restored).
  const reportedRef = useRef(history);
  useEffect(() => {
    if (reportedRef.current === history) return;
    reportedRef.current = history;
    onHistoryChangeRef.current?.(history);
  }, [history]);

  return useMemo(
    () => ({
      state: history.present,
      set,
      undo,
      redo,
      canUndo: history.past.length > 0,
      canRedo: history.future.length > 0,
      reset,
      history,
    }),
    [history, set, undo, redo, reset],
  );
}
