import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useContainerWidth } from './useContainerWidth';

type Callback = (entries: Array<Partial<ResizeObserverEntry>>) => void;

interface FakeObserver {
  callback: Callback;
  observed: Element[];
  disconnected: boolean;
}

let observers: FakeObserver[] = [];
const originalResizeObserver = window.ResizeObserver;
const widths = new WeakMap<Element, number>();

function setWidth(element: Element, width: number) {
  widths.set(element, width);
}

/** What the browser does when an observed element changes size. */
function resize(element: Element, width: number, withBorderBox = true) {
  setWidth(element, width);
  const observer = observers.find((candidate) => !candidate.disconnected && candidate.observed.includes(element));
  if (!observer) throw new Error('element is not observed');
  act(() => {
    observer.callback([
      {
        target: element,
        contentRect: { width: width - 10 } as DOMRectReadOnly,
        borderBoxSize: withBorderBox ? [{ inlineSize: width, blockSize: 10 }] : undefined,
      } as Partial<ResizeObserverEntry>,
    ]);
  });
}

function Probe({ show = true }: { show?: boolean }) {
  const [ref, width] = useContainerWidth<HTMLDivElement>();
  return (
    <div>
      <output data-testid="width">{width}</output>
      {show && <div ref={ref} data-testid="box" />}
    </div>
  );
}

describe('useContainerWidth', () => {
  beforeEach(() => {
    observers = [];
    class TestResizeObserver {
      private record: FakeObserver;
      constructor(callback: Callback) {
        this.record = { callback, observed: [], disconnected: false };
        observers.push(this.record);
      }
      observe(element: Element) {
        this.record.observed.push(element);
      }
      unobserve() {}
      disconnect() {
        this.record.disconnected = true;
      }
    }
    window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return widths.get(this) ?? 0;
    });
  });

  afterEach(() => {
    window.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
  });

  it('is 0 before the element has a size, then follows the element', () => {
    render(<Probe />);
    expect(screen.getByTestId('width')).toHaveTextContent('0');

    const box = screen.getByTestId('box');
    resize(box, 480);
    expect(screen.getByTestId('width')).toHaveTextContent('480');

    resize(box, 320);
    expect(screen.getByTestId('width')).toHaveTextContent('320');
  });

  it('measures the element itself (border box), not its content box', () => {
    render(<Probe />);
    const box = screen.getByTestId('box');
    // Old Safari reports no borderBoxSize: fall back to the element's own width, not contentRect.
    resize(box, 300, false);
    expect(screen.getByTestId('width')).toHaveTextContent('300');
  });

  it('reads the width that is already there on mount', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(256);
    render(<Probe />);
    expect(screen.getByTestId('width')).toHaveTextContent('256');
  });

  it('starts observing an element that is rendered later, and lets go when it leaves', () => {
    function Toggle() {
      const [show, setShow] = useState(false);
      return (
        <>
          <button onClick={() => setShow((value) => !value)}>toggle</button>
          <Probe show={show} />
        </>
      );
    }
    render(<Toggle />);
    expect(observers.filter((observer) => !observer.disconnected)).toHaveLength(0);

    act(() => screen.getByText('toggle').click());
    const box = screen.getByTestId('box');
    resize(box, 512);
    expect(screen.getByTestId('width')).toHaveTextContent('512');

    act(() => screen.getByText('toggle').click());
    expect(screen.getByTestId('width')).toHaveTextContent('0');
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
  });

  it('disconnects on unmount', () => {
    const { unmount } = render(<Probe />);
    expect(observers.filter((observer) => !observer.disconnected)).toHaveLength(1);
    unmount();
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
  });

  it('falls back to window resize where ResizeObserver does not exist', () => {
    // @ts-expect-error simulating an old browser
    delete window.ResizeObserver;
    render(<Probe />);
    const box = screen.getByTestId('box');
    setWidth(box, 640);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByTestId('width')).toHaveTextContent('640');
  });
});
