import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import fc from 'fast-check';
import { undoHistory, useUndoableState, type UndoHistory } from './useUndoableState';

interface Snapshot {
  n: number;
}

type Command = { type: 'set' } | { type: 'undo' } | { type: 'redo' };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Command>({ type: 'set' }) },
  { weight: 2, arbitrary: fc.constant<Command>({ type: 'undo' }) },
  { weight: 2, arbitrary: fc.constant<Command>({ type: 'redo' }) },
);

/** Everything the history still holds, oldest first. Undo and redo only move a cursor along it. */
function timeline<T>(history: UndoHistory<T>): T[] {
  return [...history.past, history.present, ...history.future];
}

describe('undoHistory (pure transitions)', () => {
  it('creates an empty history around a value', () => {
    expect(undoHistory.create('a')).toEqual({ past: [], present: 'a', future: [] });
  });

  it('set records a step and clears the redo stack', () => {
    const start: UndoHistory<string> = { past: ['a'], present: 'b', future: ['c'] };
    expect(undoHistory.set(start, 'd')).toEqual({ past: ['a', 'b'], present: 'd', future: [] });
  });

  it('set with an equal value changes nothing, not even the redo stack', () => {
    const start: UndoHistory<string> = { past: ['a'], present: 'b', future: ['c'] };
    expect(undoHistory.set(start, 'b')).toBe(start);
    const byLength = undoHistory.set(start, 'x', 200, (a, b) => a.length === b.length);
    expect(byLength).toBe(start);
  });

  it('drops the oldest step once the limit is reached', () => {
    let history = undoHistory.create(0);
    for (let value = 1; value <= 5; value += 1) history = undoHistory.set(history, value, 3);
    expect(history).toEqual({ past: [2, 3, 4], present: 5, future: [] });
  });

  it('undo and redo at the ends return the same object', () => {
    const fresh = undoHistory.create('a');
    expect(undoHistory.undo(fresh)).toBe(fresh);
    expect(undoHistory.redo(fresh)).toBe(fresh);
  });

  it('never mutates the history it is given', () => {
    const start: UndoHistory<number> = Object.freeze({
      past: Object.freeze([1, 2]) as unknown as number[],
      present: 3,
      future: Object.freeze([4]) as unknown as number[],
    });
    expect(() => {
      undoHistory.set(start, 9, 2);
      undoHistory.undo(start);
      undoHistory.redo(start);
    }).not.toThrow();
  });

  it('property: undo after set restores the exact previous value', () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 60 }), fc.integer({ min: 1, max: 8 }), (commands, limit) => {
        let counter = 0;
        let history = undoHistory.create<Snapshot>({ n: counter });
        for (const command of commands) {
          if (command.type === 'set') {
            const before = history.present;
            const after = undoHistory.set(history, { n: ++counter }, limit);
            // Same object back, not a copy: the snapshot is the undo step.
            expect(undoHistory.undo(after).present).toBe(before);
            expect(undoHistory.redo(undoHistory.undo(after)).present).toBe(after.present);
            history = after;
          } else {
            history = undoHistory[command.type](history);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('property: undo and redo are inverses wherever both can run', () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 60 }), fc.integer({ min: 1, max: 8 }), (commands, limit) => {
        let counter = 0;
        let history = undoHistory.create<Snapshot>({ n: counter });
        for (const command of commands) {
          history = command.type === 'set' ? undoHistory.set(history, { n: ++counter }, limit) : undoHistory[command.type](history);
          if (history.future.length > 0) expect(undoHistory.undo(undoHistory.redo(history))).toEqual(history);
          if (history.past.length > 0) expect(undoHistory.redo(undoHistory.undo(history))).toEqual(history);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('property: nothing is lost except by a set clearing redo or the limit dropping the oldest', () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 80 }), fc.integer({ min: 1, max: 8 }), (commands, limit) => {
        let counter = 0;
        let history = undoHistory.create<Snapshot>({ n: counter });
        for (const command of commands) {
          const before = history;
          if (command.type === 'set') {
            const value = { n: ++counter };
            history = undoHistory.set(before, value, limit);
            // Kept: everything up to the cursor, then the new value. Lost: the redo stack, and the oldest steps over the limit.
            const expected = [...before.past, before.present, value];
            expect(timeline(history)).toEqual(expected.slice(Math.max(0, expected.length - (limit + 1))));
            expect(history.future).toEqual([]);
          } else {
            history = undoHistory[command.type](before);
            // The same snapshots in the same order; only the cursor moved, by at most one.
            const after = timeline(history);
            const previous = timeline(before);
            expect(after).toHaveLength(previous.length);
            after.forEach((snapshot, index) => expect(snapshot).toBe(previous[index]));
            const moved = history.past.length - before.past.length;
            const expectedMove = command.type === 'undo' ? (before.past.length > 0 ? -1 : 0) : before.future.length > 0 ? 1 : 0;
            expect(moved).toBe(expectedMove);
          }
          expect(history.past.length).toBeLessThanOrEqual(limit);
          expect(history.past.length + history.future.length).toBeLessThanOrEqual(limit);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('useUndoableState', () => {
  it('starts from a value, an initializer, or a stored history', () => {
    expect(renderHook(() => useUndoableState('a')).result.current.history).toEqual({ past: [], present: 'a', future: [] });
    expect(renderHook(() => useUndoableState(() => 'b')).result.current.state).toBe('b');

    const stored: UndoHistory<string> = { past: ['a'], present: 'b', future: ['c'] };
    const { result } = renderHook(() => useUndoableState<string>(stored));
    expect(result.current.state).toBe('b');
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(true);
  });

  it('sets, undoes and redoes', () => {
    const { result } = renderHook(() => useUndoableState<string[]>(['a']));
    expect(result.current.canUndo).toBe(false);

    act(() => result.current.set(['a', 'b']));
    act(() => result.current.set((previous) => [...previous, 'c']));
    expect(result.current.state).toEqual(['a', 'b', 'c']);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);

    act(() => result.current.undo());
    expect(result.current.state).toEqual(['a', 'b']);
    expect(result.current.canRedo).toBe(true);

    act(() => result.current.redo());
    expect(result.current.state).toEqual(['a', 'b', 'c']);

    act(() => result.current.undo());
    act(() => result.current.set(['z']));
    expect(result.current.canRedo).toBe(false);
    expect(result.current.history.past).toEqual([['a'], ['a', 'b']]);
  });

  it('applies every call made in the same tick, in order', () => {
    const { result } = renderHook(() => useUndoableState(0));
    act(() => {
      result.current.set(1);
      result.current.set((previous) => previous + 1);
      result.current.set((previous) => previous + 1);
      // A fast double click on Undo, then an edit straight after it.
      result.current.undo();
      result.current.undo();
      result.current.redo();
      result.current.set((previous) => previous * 10);
    });
    expect(result.current.history).toEqual({ past: [0, 1, 2], present: 20, future: [] });
  });

  it('property: a burst of calls in one tick equals applying the transitions one by one', () => {
    fc.assert(
      fc.property(fc.array(commandArb, { maxLength: 40 }), fc.integer({ min: 1, max: 6 }), (commands, limit) => {
        const { result, unmount } = renderHook(() => useUndoableState(0, { limit }));
        let expected = undoHistory.create(0);
        let counter = 0;
        act(() => {
          for (const command of commands) {
            if (command.type === 'set') {
              const value = ++counter;
              result.current.set(value);
              expected = undoHistory.set(expected, value, limit);
            } else {
              result.current[command.type]();
              expected = undoHistory[command.type](expected);
            }
          }
        });
        expect(result.current.history).toEqual(expected);
        expect(result.current.canUndo).toBe(expected.past.length > 0);
        expect(result.current.canRedo).toBe(expected.future.length > 0);
        unmount();
      }),
      { numRuns: 100 },
    );
  });

  it('does not record a step for an equal value', () => {
    const isEqual = (a: { id: number }, b: { id: number }) => a.id === b.id;
    const { result } = renderHook(() => useUndoableState({ id: 1 }, { isEqual }));
    act(() => result.current.set({ id: 1 }));
    expect(result.current.canUndo).toBe(false);
    act(() => result.current.set({ id: 2 }));
    expect(result.current.canUndo).toBe(true);
  });

  it('honours the limit', () => {
    const { result } = renderHook(() => useUndoableState(0, { limit: 2 }));
    act(() => {
      for (let value = 1; value <= 5; value += 1) result.current.set(value);
    });
    expect(result.current.history).toEqual({ past: [3, 4], present: 5, future: [] });
  });

  it('reset replaces everything, with a value or a whole history', () => {
    const { result } = renderHook(() => useUndoableState('a'));
    act(() => result.current.set('b'));
    act(() => result.current.reset('fresh'));
    expect(result.current.history).toEqual({ past: [], present: 'fresh', future: [] });

    act(() => result.current.reset({ past: ['x'], present: 'y', future: ['z'] }));
    expect(result.current.state).toBe('y');
    act(() => result.current.redo());
    expect(result.current.state).toBe('z');
  });

  it('reports each change once, and never the initial state', () => {
    const onHistoryChange = vi.fn();
    const { result } = renderHook(() => useUndoableState('a', { onHistoryChange }));
    expect(onHistoryChange).not.toHaveBeenCalled();

    act(() => result.current.set('b'));
    expect(onHistoryChange).toHaveBeenCalledTimes(1);
    expect(onHistoryChange).toHaveBeenLastCalledWith({ past: ['a'], present: 'b', future: [] });

    act(() => result.current.undo());
    expect(onHistoryChange).toHaveBeenCalledTimes(2);

    // Nothing to undo: no change, no report.
    act(() => result.current.undo());
    expect(onHistoryChange).toHaveBeenCalledTimes(2);
  });

  it('does not report the initial state under StrictMode either', () => {
    const onHistoryChange = vi.fn();
    const { result } = renderHook(() => useUndoableState('a', { onHistoryChange }), { wrapper: StrictMode });
    expect(onHistoryChange).not.toHaveBeenCalled();
    act(() => result.current.set('b'));
    expect(onHistoryChange).toHaveBeenCalledTimes(1);
  });

  it('keeps set, undo, redo and reset stable between renders', () => {
    const { result } = renderHook(() => useUndoableState(0));
    const first = result.current;
    act(() => result.current.set(1));
    expect(result.current.set).toBe(first.set);
    expect(result.current.undo).toBe(first.undo);
    expect(result.current.redo).toBe(first.redo);
    expect(result.current.reset).toBe(first.reset);
  });
});
