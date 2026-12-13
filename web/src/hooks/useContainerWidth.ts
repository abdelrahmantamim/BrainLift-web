import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

function widthOf(element: HTMLElement): number {
  // offsetWidth is the laid-out border-box width and, unlike
  // getBoundingClientRect, is not distorted by CSS transforms on an ancestor.
  return element.offsetWidth || element.getBoundingClientRect().width || 0;
}

/**
 * Width of an element (its own border box), kept up to date with a
 * ResizeObserver. Use it when a component must lay itself out by the space it
 * was GIVEN (a card inside a narrow column) rather than by the viewport, which
 * is all a media query can see.
 *
 *   const [ref, width] = useContainerWidth<HTMLDivElement>();
 *   <div ref={ref}>{width > 0 && width < 420 ? <Stacked /> : <SideBySide />}</div>
 *
 * The width is 0 until the element has been measured.
 */
export function useContainerWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  const [element, setElement] = useState<T | null>(null);

  // The ref can start pointing at a different node on any render (the element
  // is rendered conditionally, or its key changes) without this hook being
  // told, so compare after every commit. It cannot loop: the state only
  // changes when the node did.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (ref.current !== element) setElement(ref.current);
  });

  useEffect(() => {
    if (!element) {
      setWidth(0);
      return;
    }

    setWidth(widthOf(element));

    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => setWidth(widthOf(element));
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.borderBoxSize?.[0];
      setWidth(box ? box.inlineSize : widthOf(element) || entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [ref, width];
}
