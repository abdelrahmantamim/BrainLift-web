import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { fitTagCount } from './tagFit';

interface TagListProps {
  tags: readonly string[];
  /** Rows the chips may take before the rest collapses into "+N". */
  maxLines?: number;
  className?: string;
}

const CHIP =
  'inline-block max-w-full truncate rounded-full border border-pg-border/40 bg-pg-lilac/15 px-2 py-0.5 align-top text-xs font-body text-pg-text';

/**
 * Tags as chips that wrap, and collapse to "+N" after `maxLines` rows. The
 * cut-off is measured, not guessed, so it is right at every card width and
 * for tags of any length; a single very long tag is truncated inside its
 * own chip instead of pushing the card wider.
 */
export function TagList({ tags, maxLines = 2, className }: TagListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // `round` makes a new measurement happen even when the count does not
  // change (all tags were showing, and the card just got narrower).
  const [fit, setFit] = useState({ visible: tags.length, round: 0 });
  const visible = fit.visible;
  const tagsKey = tags.join('\u0000');
  const total = tags.length;

  // New tags: measure from "all of them" again.
  useLayoutEffect(() => {
    setFit((current) => ({ visible: total, round: current.round + 1 }));
  }, [tagsKey, total]);

  // A different width: same. Height changes are our own doing and are ignored.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;
    let lastWidth = container.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      setFit((current) => ({ visible: total, round: current.round + 1 }));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [total]);

  // After every change: if the chips take too many rows, show fewer and look
  // again. It ends because the count only goes down.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const tops = Array.from(container.children, (child) => (child as HTMLElement).offsetTop);
    const shown = Math.min(fit.visible, total);
    const fits = fitTagCount(tops, shown, maxLines);
    if (fits < shown) setFit({ visible: fits, round: fit.round });
  }, [fit, total, maxLines]);

  if (total === 0) return null;

  const shown = Math.min(visible, total);
  const hidden = tags.slice(shown);

  return (
    <div
      ref={containerRef}
      data-testid="deck-tags"
      aria-label={`Tags: ${tags.join(', ')}`}
      className={cn('flex min-w-0 flex-wrap items-start gap-1.5', className)}
    >
      {tags.slice(0, shown).map((tag, index) => (
        <span key={`${index}:${tag}`} className={CHIP} title={tag}>
          {tag}
        </span>
      ))}
      {hidden.length > 0 && (
        <span data-testid="deck-tags-more" className={cn(CHIP, 'bg-pg-cream font-semibold')} title={hidden.join(', ')}>
          +{hidden.length}
        </span>
      )}
    </div>
  );
}
