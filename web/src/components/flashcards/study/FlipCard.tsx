import React from 'react';
import { GitCompareArrows } from 'lucide-react';
import { cn } from '@/lib/utils';

interface FlipCardProps {
  cardId: string;
  question: string;
  answer: string;
  citation?: string | null;
  side: 'front' | 'back';
  onFlip: () => void;
  /** The card has copies from other devices waiting to be compared. */
  toReview?: boolean;
}

const FACE =
  'backface-hidden absolute inset-0 flex min-w-0 flex-col rounded-2xl border-3 border-pg-border bg-pg-surface p-5 text-center sm:p-8';

/**
 * A two-sided card. Mount it with `key={cardId}`: a new card then starts on
 * its front with no animation, and because the answer is only in the page
 * while the back is showing, the next card's answer can never flash by while
 * the previous one turns back.
 */
export const FlipCard: React.FC<FlipCardProps> = ({ cardId, question, answer, citation, side, onFlip, toReview }) => {
  const showingBack = side === 'back';
  return (
    <div className="perspective-1000 relative h-72 w-full min-w-0 sm:h-96">
      <div
        role="button"
        tabIndex={0}
        data-testid="study-card"
        data-side={side}
        data-card-id={cardId}
        aria-pressed={showingBack}
        title={showingBack ? 'Show the question' : 'Show the answer'}
        onClick={onFlip}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onFlip();
          }
        }}
        className={cn(
          'transform-style-3d absolute inset-0 cursor-pointer rounded-2xl transition-transform duration-500 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-pg-teal/40',
          showingBack && 'rotate-y-180',
        )}
      >
        <div className={cn(FACE, 'shadow-clay-coral')} aria-hidden={showingBack}>
          <p className="mb-3 flex shrink-0 items-center justify-center gap-2 font-body text-sm text-pg-text-secondary">
            Question
            {toReview && (
              <span data-testid="card-to-review" className="inline-flex items-center gap-1 rounded-full border border-pg-border/40 bg-pg-cream px-2 py-0.5 text-xs font-semibold text-pg-text">
                <GitCompareArrows className="h-3 w-3" aria-hidden="true" />
                to review
              </span>
            )}
          </p>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto">
            <div className="min-w-0 max-w-full">
              <h2 data-testid="study-question" className="whitespace-pre-wrap break-words font-heading text-xl font-semibold text-pg-navy [overflow-wrap:anywhere] sm:text-2xl">
                {question}
              </h2>
              {citation && <p className="mt-4 break-words font-body text-sm text-pg-text-secondary">Source: {citation}</p>}
            </div>
          </div>
        </div>

        <div className={cn(FACE, 'rotate-y-180 shadow-clay-teal')} aria-hidden={!showingBack}>
          <p className="mb-3 shrink-0 font-body text-sm text-pg-text-secondary">Answer</p>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto">
            <div className="min-w-0 max-w-full">
              {showingBack && (
                <h2 data-testid="study-answer" className="whitespace-pre-wrap break-words font-heading text-xl font-semibold text-pg-navy [overflow-wrap:anywhere] sm:text-2xl">
                  {answer}
                </h2>
              )}
              {showingBack && citation && (
                <p className="mt-4 break-words font-body text-sm text-pg-text-secondary">Source: {citation}</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
