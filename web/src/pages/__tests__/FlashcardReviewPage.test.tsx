import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { FakeSync } from '@/components/flashcards/testing/fakeSync';

const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
vi.mock('@/sync', async () => {
  const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
  fake.current = createFakeSync();
  return fake.current.module;
});

import { FlashcardReviewPage } from '../FlashcardReviewPage';

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

function renderReview(deckId: string) {
  return render(
    <MemoryRouter initialEntries={[`/flashcards/${deckId}/review`]}>
      <Routes>
        <Route path="/flashcards/:id/review" element={<FlashcardReviewPage />} />
        <Route path="*" element={<div data-testid="elsewhere" />} />
      </Routes>
    </MemoryRouter>,
  );
}

const seed = () =>
  fake.current.seedDeck({
    id: 'deck-1',
    name: 'Biology',
    cards: [
      { id: 'c1', question: 'Question one', answer: 'Answer one', nextDue: FUTURE },
      { id: 'c2', question: 'Question two', answer: 'Answer two' },
      { id: 'c3', question: 'Question three', answer: 'Answer three', nextDue: FUTURE },
    ],
  });

const shown = () => screen.getByTestId('study-card');

beforeEach(() => fake.current.reset());

describe('FlashcardReviewPage', () => {
  it('browses every card in deck order, due or not', async () => {
    const user = userEvent.setup();
    renderReview(seed());
    await screen.findByTestId('study-card');
    expect(shown()).toHaveAttribute('data-card-id', 'c1');
    expect(screen.getByTestId('review-progress')).toHaveTextContent('1 / 3');
    expect(screen.getByTestId('review-previous')).toBeDisabled();
    await user.click(screen.getByTestId('review-next'));
    await user.click(screen.getByTestId('review-next'));
    expect(shown()).toHaveAttribute('data-card-id', 'c3');
    expect(screen.getByTestId('review-next')).toBeDisabled();
    await user.click(screen.getByTestId('review-restart'));
    expect(shown()).toHaveAttribute('data-card-id', 'c1');
  });

  it('shows the answer only after turning the card, and the next card front side up', async () => {
    const user = userEvent.setup();
    renderReview(seed());
    await screen.findByTestId('study-card');
    expect(screen.queryByText('Answer one')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('study-flip'));
    expect(shown()).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('study-answer')).toHaveTextContent('Answer one');
    await user.click(screen.getByTestId('review-next'));
    expect(shown()).toHaveAttribute('data-side', 'front');
    expect(screen.queryByTestId('study-answer')).not.toBeInTheDocument();
  });

  it('keeps the position and the side for the next visit', async () => {
    const user = userEvent.setup();
    const deckId = seed();
    const first = renderReview(deckId);
    await user.click(await screen.findByTestId('review-next'));
    await user.click(screen.getByTestId('study-flip'));
    expect(fake.current.drafts.get(`flashcard-review:${deckId}`)).toMatchObject({ cardId: 'c2', side: 'back' });
    first.unmount();

    renderReview(deckId);
    await screen.findByTestId('study-card');
    expect(shown()).toHaveAttribute('data-card-id', 'c2');
    expect(shown()).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('review-progress')).toHaveTextContent('2 / 3');
  });

  it('never changes a schedule or records a session, also offline', async () => {
    const user = userEvent.setup();
    const deckId = seed();
    fake.current.setOnline(false);
    const before = fake.current.cardsOf(deckId);
    renderReview(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    await user.click(screen.getByTestId('review-next'));
    await user.click(screen.getByTestId('review-shuffle'));
    await user.click(screen.getByTestId('review-deck-order'));
    expect(fake.current.calls).toEqual([]);
    expect(fake.current.cardsOf(deckId)).toEqual(before);
  });

  it('shuffles for this viewing only', async () => {
    const user = userEvent.setup();
    const deckId = seed();
    renderReview(deckId);
    await user.click(await screen.findByTestId('review-shuffle'));
    const draft = fake.current.drafts.get(`flashcard-review:${deckId}`) as { order: string[] };
    expect([...draft.order].sort()).toEqual(['c1', 'c2', 'c3']);
    expect(draft.order).not.toEqual(['c1', 'c2', 'c3']);
    expect(shown()).toHaveAttribute('data-card-id', draft.order[0]);
    // the deck itself keeps its order
    expect(fake.current.cardsOf(deckId).map((card) => card.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('shows nothing until the saved place has been read, then explains an empty deck', async () => {
    const deckId = fake.current.seedDeck({ id: 'deck-2', name: 'Empty' });
    renderReview(deckId);
    expect(screen.getByTestId('review-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('review-empty')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('review-empty')).toHaveTextContent('no cards yet'));
  });
});
