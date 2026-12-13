import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { FakeSync } from '@/components/flashcards/testing/fakeSync';

const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
vi.mock('@/sync', async () => {
  const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
  fake.current = createFakeSync();
  return fake.current.module;
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { FlashcardCreatePage } from '../FlashcardCreatePage';

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderCreate() {
  return render(
    <MemoryRouter initialEntries={['/flashcards/create/manual']}>
      <Routes>
        <Route path="/flashcards/create/manual" element={<FlashcardCreatePage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const rows = () => screen.getAllByTestId('create-row');
const fillRow = async (user: ReturnType<typeof userEvent.setup>, index: number, question: string, answer: string) => {
  const row = within(rows()[index]);
  if (question) await user.type(row.getByTestId('card-question-input'), question);
  if (answer) await user.type(row.getByTestId('card-answer-input'), answer);
};

beforeEach(() => {
  fake.current.reset();
  toast.error.mockReset();
});

describe('FlashcardCreatePage', () => {
  it('creates the deck through sync with its category, tags and cards, clears the draft and goes to the list', async () => {
    const user = userEvent.setup();
    renderCreate();
    await user.type(await screen.findByTestId('deck-name-input'), 'Cell biology');
    await user.selectOptions(screen.getByTestId('deck-category-select'), 'science');
    await user.type(screen.getByTestId('deck-tags-input'), 'exam{Enter}cells,');
    await fillRow(user, 0, 'What makes ATP?', 'Mitochondria');
    await fillRow(user, 1, 'What holds DNA?', 'The nucleus');
    await user.click(screen.getByTestId('create-deck-save'));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/flashcards'));
    expect(fake.current.callsTo('decks.create')).toEqual([
      {
        name: 'decks.create',
        args: [
          {
            name: 'Cell biology',
            category: 'science',
            tags: ['exam', 'cells'],
            cards: [
              { question: 'What makes ATP?', answer: 'Mitochondria' },
              { question: 'What holds DNA?', answer: 'The nucleus' },
            ],
          },
        ],
      },
    ]);
    expect(fake.current.drafts.has('deck-create')).toBe(false);
    expect(fake.current.allDecks()).toHaveLength(1);
  });

  it('works offline the same way', async () => {
    const user = userEvent.setup();
    fake.current.setOnline(false);
    renderCreate();
    await user.type(await screen.findByTestId('deck-name-input'), 'Offline deck');
    await fillRow(user, 0, 'Q', 'A');
    await user.click(screen.getByTestId('create-deck-save'));
    await waitFor(() => expect(fake.current.allDecks()).toHaveLength(1));
  });

  it('has no 20-card cap', async () => {
    const user = userEvent.setup();
    renderCreate();
    await screen.findByTestId('deck-name-input');
    for (let count = rows().length; count < 25; count += 1) await user.click(screen.getByTestId('create-add-card'));
    expect(rows()).toHaveLength(25);
    expect(screen.getByTestId('create-add-card')).toBeEnabled();
  });

  it('keeps everything typed in a draft and restores it after leaving the page', async () => {
    const user = userEvent.setup();
    const first = renderCreate();
    await user.type(await screen.findByTestId('deck-name-input'), 'Half-written');
    await user.type(screen.getByTestId('deck-tags-input'), 'draft{Enter}');
    await fillRow(user, 0, 'Only a question so far', '');
    await user.click(screen.getByTestId('create-add-card'));
    expect(fake.current.drafts.get('deck-create')).toMatchObject({ name: 'Half-written', tags: ['draft'] });
    first.unmount();

    renderCreate();
    await waitFor(() => expect(screen.getByTestId('deck-name-input')).toHaveValue('Half-written'));
    expect(rows()).toHaveLength(3);
    expect(within(rows()[0]).getByTestId('card-question-input')).toHaveValue('Only a question so far');
    expect(screen.getByTestId('deck-tags-input-chip')).toHaveTextContent('draft');
    expect(fake.current.callsTo('decks.create')).toHaveLength(0);
  });

  it('does not save without a name, without a card, or with a half-filled card, and says what is missing', async () => {
    const user = userEvent.setup();
    renderCreate();
    await user.click(await screen.findByTestId('create-deck-save'));
    expect(screen.getByText('Give the deck a name.')).toBeInTheDocument();
    expect(screen.getByText(/at least one card/i)).toBeInTheDocument();

    await user.type(screen.getByTestId('deck-name-input'), 'Deck');
    await fillRow(user, 0, 'Q1', 'A1');
    await fillRow(user, 1, 'Question without an answer', '');
    await user.click(screen.getByTestId('create-deck-save'));
    expect(screen.getByText(/needs both a question and an answer/i)).toBeInTheDocument();
    expect(fake.current.callsTo('decks.create')).toHaveLength(0);

    // completely empty rows are simply left out
    await user.clear(within(rows()[1]).getByTestId('card-question-input'));
    await user.click(screen.getByTestId('create-deck-save'));
    await waitFor(() => expect(fake.current.callsTo('decks.create')).toHaveLength(1));
    expect((fake.current.callsTo('decks.create')[0].args[0] as { cards: unknown[] }).cards).toEqual([{ question: 'Q1', answer: 'A1' }]);
  });

  it('has always-rendered controls to move and remove rows', async () => {
    const user = userEvent.setup();
    renderCreate();
    await screen.findByTestId('deck-name-input');
    await fillRow(user, 0, 'first', 'a');
    await fillRow(user, 1, 'second', 'b');
    await user.click(within(rows()[0]).getByRole('button', { name: 'Move card 1 down' }));
    expect(within(rows()[0]).getByTestId('card-question-input')).toHaveValue('second');
    await user.click(within(rows()[0]).getByTestId('create-row-remove'));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]).getByTestId('card-question-input')).toHaveValue('first');
    // the last row cannot be removed
    expect(within(rows()[0]).getByTestId('create-row-remove')).toBeDisabled();
  });

  it('keeps the form and shows the reason when saving fails', async () => {
    const user = userEvent.setup();
    renderCreate();
    await user.type(await screen.findByTestId('deck-name-input'), 'Deck');
    await fillRow(user, 0, 'Q', 'A');
    fake.current.failNextCall('decks.create', new Error('The device storage is full'));
    await user.click(screen.getByTestId('create-deck-save'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The device storage is full'));
    expect(screen.getByTestId('deck-name-input')).toHaveValue('Deck');
    expect(fake.current.drafts.get('deck-create')).toMatchObject({ name: 'Deck' });
  });

  it('discards the draft on request', async () => {
    const user = userEvent.setup();
    renderCreate();
    await user.type(await screen.findByTestId('deck-name-input'), 'Never mind');
    await user.click(screen.getByTestId('create-deck-discard'));
    expect(screen.getByTestId('location')).toHaveTextContent('/flashcards');
    expect(fake.current.drafts.has('deck-create')).toBe(false);
  });
});
