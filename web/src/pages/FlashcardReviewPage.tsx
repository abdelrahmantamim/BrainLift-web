import React, { useCallback, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Home, ListOrdered, Pencil, RotateCw, Shuffle, X } from 'lucide-react';
import { useDeck, useDeckCards, useDraft } from '@/sync';
import { FlipCard } from '@/components/flashcards/study/FlipCard';
import {
  INITIAL_REVIEW,
  isReviewDraft,
  resolveReview,
  reviewDraftKey,
  shuffledOrder,
  type ReviewDraft,
} from '@/components/flashcards/study/reviewPosition';

/**
 * Browse every card of a deck, in order or shuffled. Reads the local store
 * only, so it works offline, and it never changes a card's schedule. The
 * place (card, side, shuffled order) is kept in a draft.
 */
export const FlashcardReviewPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const deckId = id ?? '';
  const navigate = useNavigate();
  const deck = useDeck(id);
  const deckCards = useDeckCards(id);
  const draft = useDraft<ReviewDraft>(reviewDraftKey(deckId), INITIAL_REVIEW);
  const { setValue } = draft;

  const position = isReviewDraft(draft.value) ? draft.value : INITIAL_REVIEW;
  const { cards, index } = useMemo(() => resolveReview(deckCards.data, position), [deckCards.data, position]);

  const update = useCallback(
    (change: (current: ReviewDraft) => ReviewDraft) => {
      setValue((previous) => change(isReviewDraft(previous) ? previous : INITIAL_REVIEW));
    },
    [setValue],
  );

  const goTo = (target: number) => {
    const card = cards[Math.max(0, Math.min(cards.length - 1, target))];
    if (card) update((current) => ({ ...current, cardId: card.id, side: 'front' }));
  };

  const flip = () => {
    const card = cards[index];
    if (!card) return;
    // The id is pinned on the first flip too, so the side belongs to this card.
    update((current) => ({ ...current, cardId: card.id, side: current.side === 'front' ? 'back' : 'front' }));
  };

  const shuffle = () => {
    const order = shuffledOrder(cards.map((card) => card.id));
    update(() => ({ v: 1, order, cardId: order[0] ?? null, side: 'front' }));
  };

  const deckOrder = () => {
    update(() => ({ v: 1, order: null, cardId: deckCards.data[0]?.id ?? null, side: 'front' }));
  };

  // Nothing is shown before the saved place and the cards have been read.
  if (!draft.ready || deck.loading || deckCards.loading) {
    return <div data-testid="review-loading" aria-busy="true" className="min-h-[40vh]" />;
  }

  if (!deck.data || cards.length === 0) {
    return (
      <div className="mx-auto w-full min-w-0 max-w-3xl px-0 py-2 sm:px-2 sm:py-6" data-testid="review-empty">
        <div className="rounded-2xl border-3 border-pg-navy bg-pg-surface p-5 text-center shadow-clay-teal sm:p-8">
          <h1 className="mb-2 break-words font-heading text-2xl text-pg-navy [overflow-wrap:anywhere]">
            {deck.data ? deck.data.name : 'This deck isn’t here'}
          </h1>
          <p className="mb-6 font-body text-pg-text-secondary">
            {deck.data ? 'This deck has no cards yet.' : 'It may have been deleted, or it has not reached this device yet.'}
          </p>
          <div className="flex flex-col justify-center gap-3 sm:flex-row">
            {deck.data && (
              <button type="button" onClick={() => navigate(`/flashcards/${deckId}/edit`)} className="pg-btn pg-btn-coral justify-center">
                <Pencil className="h-5 w-5" aria-hidden="true" />
                Add cards
              </button>
            )}
            <button type="button" onClick={() => navigate('/flashcards')} className="pg-btn pg-btn-outline justify-center">
              <Home className="h-5 w-5" aria-hidden="true" />
              Back to decks
            </button>
          </div>
        </div>
      </div>
    );
  }

  const currentCard = cards[index];
  const side = position.cardId === currentCard.id ? position.side : 'front';
  const isLast = index === cards.length - 1;
  const shuffled = position.order !== null;

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl px-0 py-2 sm:px-2 sm:py-6" data-testid="review-session">
      <div className="mb-4 flex min-w-0 items-center gap-3 sm:mb-6">
        <button
          type="button"
          aria-label="Back to decks"
          title="Back to decks"
          onClick={() => navigate('/flashcards')}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="mb-2 flex min-w-0 items-center justify-between gap-3 font-body text-sm text-pg-text-secondary">
            <span className="truncate" title={deck.data.name}>
              {deck.data.name} · Browse
            </span>
            <span data-testid="review-progress" data-current={index + 1} data-total={cards.length} className="shrink-0 font-semibold text-pg-text">
              {index + 1} / {cards.length}
            </span>
          </div>
          <div className="pg-xp-track h-2">
            <div className="pg-xp-fill transition-all duration-300" style={{ width: `${((index + 1) / cards.length) * 100}%` }} />
          </div>
        </div>

        <button
          type="button"
          data-testid={shuffled ? 'review-deck-order' : 'review-shuffle'}
          aria-label={shuffled ? 'Back to deck order' : 'Shuffle (for this viewing only)'}
          title={shuffled ? 'Back to deck order' : 'Shuffle (for this viewing only)'}
          onClick={shuffled ? deckOrder : shuffle}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream"
        >
          {shuffled ? <ListOrdered className="h-5 w-5" aria-hidden="true" /> : <Shuffle className="h-5 w-5" aria-hidden="true" />}
        </button>
      </div>

      <div className="mb-6">
        <FlipCard
          key={currentCard.id}
          cardId={currentCard.id}
          question={currentCard.question}
          answer={currentCard.answer}
          citation={currentCard.citation}
          side={side}
          onFlip={flip}
          toReview={!!currentCard.conflictId}
        />
      </div>

      <div className="space-y-3">
        <button type="button" data-testid="study-flip" onClick={flip} className="pg-btn pg-btn-coral w-full justify-center">
          <RotateCw className="h-5 w-5" aria-hidden="true" />
          {side === 'back' ? 'Show question' : 'Show answer'}
        </button>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            data-testid="review-previous"
            onClick={() => goTo(index - 1)}
            disabled={index === 0}
            className="pg-btn pg-btn-outline justify-center disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ChevronLeft className="h-5 w-5" aria-hidden="true" />
            Previous
          </button>
          <button
            type="button"
            data-testid="review-next"
            onClick={() => goTo(index + 1)}
            disabled={isLast}
            className="pg-btn pg-btn-outline justify-center disabled:cursor-not-allowed disabled:opacity-50"
          >
            Next
            <ChevronRight className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {isLast && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button type="button" data-testid="review-restart" onClick={() => goTo(0)} className="pg-btn pg-btn-outline justify-center">
              Start over
            </button>
            <button type="button" onClick={() => navigate('/flashcards')} className="pg-btn pg-btn-teal justify-center">
              <Home className="h-5 w-5" aria-hidden="true" />
              Back to decks
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
