import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { FakeSync } from '@/components/flashcards/testing/fakeSync';

const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
vi.mock('@/sync', async () => {
  const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
  fake.current = createFakeSync();
  return fake.current.module;
});
vi.mock('@/components/sync/ConflictBanner', () => ({
  ConflictBanner: ({ scope }: { scope: unknown }) => <div data-testid="conflict-banner" data-scope={JSON.stringify(scope)} />,
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { FlashcardEditPage } from '../FlashcardEditPage';
import { deckEditDraftKey, resetDeckEditorSessions } from '@/components/flashcards/editor/DeckEditorSession';

const DECK = 'deck-1';
const DUE = new Date(Date.now() + 5 * 86_400_000).toISOString();

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderEdit(deckId = DECK, strict = false) {
  const tree = (
    <MemoryRouter initialEntries={[`/flashcards/${deckId}/edit`]}>
      <Routes>
        <Route path="/flashcards/:id/edit" element={<FlashcardEditPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const seed = () =>
  fake.current.seedDeck({
    id: DECK,
    name: 'Biology',
    category: 'science',
    tags: ['exam'],
    cards: [
      { id: 'c1', question: 'Q1', answer: 'A1' },
      { id: 'c2', question: 'Q2', answer: 'A2', nextDue: DUE, interval: 6, repetitions: 2, easeFactor: 2.6 },
      { id: 'c3', question: 'Q3', answer: 'A3' },
    ],
  });

const rows = () => screen.queryAllByTestId('edit-row');
const rowIds = () => rows().map((row) => row.getAttribute('data-card-id'));
const row = (cardId: string) => {
  const found = rows().find((element) => element.getAttribute('data-card-id') === cardId);
  if (!found) throw new Error(`no row for ${cardId}`);
  return within(found);
};
const storeIds = () => fake.current.cardsOf(DECK).map((card) => card.id);
const mutations = () => fake.current.calls.filter((call) => call.name !== 'requestSync');
const saved = () => waitFor(() => expect(screen.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved'));
const ready = () => screen.findByTestId('deck-edit-page');

beforeEach(() => {
  resetDeckEditorSessions();
  fake.current.reset();
  toast.error.mockReset();
});

afterEach(() => {
  resetDeckEditorSessions();
});

describe('FlashcardEditPage', () => {
  it('shows the deck as it is saved, with nothing to undo and nothing sent', async () => {
    seed();
    renderEdit();
    await ready();
    expect(screen.getByTestId('deck-name-input')).toHaveValue('Biology');
    expect(screen.getByTestId('deck-category-select')).toHaveValue('science');
    expect(screen.getByTestId('deck-tags-input-chip')).toHaveTextContent('exam');
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    expect(row('c2').getByTestId('card-question-input')).toHaveValue('Q2');
    expect(row('c2').getByTestId('card-answer-input')).toHaveValue('A2');
    expect(screen.getByTestId('edit-undo')).toBeDisabled();
    expect(screen.getByTestId('edit-redo')).toBeDisabled();
    expect(screen.getByTestId('edit-save-status')).toHaveTextContent('Saved');
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-scope', JSON.stringify({ deckId: DECK }));
    expect(mutations()).toEqual([]);
  });

  it('saves a renamed deck with one call for the whole burst of typing, and one Undo takes it all back', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    const name = screen.getByTestId('deck-name-input');
    await user.clear(name);
    await user.type(name, 'Cell biology');
    await user.tab();
    await waitFor(() => expect(fake.current.deck(DECK)?.name).toBe('Cell biology'));
    await saved();
    expect(fake.current.callsTo('decks.update')).toEqual([{ name: 'decks.update', args: [DECK, { name: 'Cell biology' }] }]);

    await user.click(screen.getByTestId('edit-undo'));
    expect(name).toHaveValue('Biology');
    await waitFor(() => expect(fake.current.deck(DECK)?.name).toBe('Biology'));
    expect(screen.getByTestId('edit-undo')).toBeDisabled();
    await user.click(screen.getByTestId('edit-redo'));
    expect(name).toHaveValue('Cell biology');
    await waitFor(() => expect(fake.current.deck(DECK)?.name).toBe('Cell biology'));
  });

  it('undoes text that is still being typed: the keystrokes in flight are not lost and not left behind', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    const question = row('c1').getByTestId('card-question-input');
    await user.type(question, ' edited');
    expect(question).toHaveValue('Q1 edited');
    // no blur, no pause: Undo right away
    expect(screen.getByTestId('edit-undo')).toBeEnabled();
    fireEvent.click(screen.getByTestId('edit-undo'));
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1');
    await saved();
    expect(fake.current.cardsOf(DECK)[0].question).toBe('Q1');
    fireEvent.click(screen.getByTestId('edit-redo'));
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1 edited');
    await waitFor(() => expect(fake.current.cardsOf(DECK)[0].question).toBe('Q1 edited'));
  });

  it('edits a card with one minimal update', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.type(row('c2').getByTestId('card-answer-input'), '!');
    await user.tab();
    await waitFor(() => expect(fake.current.cardsOf(DECK)[1].answer).toBe('A2!'));
    await saved();
    expect(mutations()).toEqual([{ name: 'cards.update', args: ['c2', { answer: 'A2!' }] }]);
  });

  it('adds a card at the end, focuses it, and creates it once there is something in it', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.click(screen.getByTestId('edit-add'));
    expect(rows()).toHaveLength(4);
    const newId = rowIds()[3] as string;
    expect(row(newId).getByTestId('card-question-input')).toHaveFocus();
    await saved();
    // an empty row is not a card yet
    expect(mutations()).toEqual([]);

    await user.keyboard('New question');
    await user.type(row(newId).getByTestId('card-answer-input'), 'New answer');
    await user.tab();
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3', newId]));
    await saved();
    expect(fake.current.cardsOf(DECK)[3]).toMatchObject({ id: newId, question: 'New question', answer: 'New answer' });
    const creates = fake.current.callsTo('cards.create');
    expect(creates).toHaveLength(1);
    expect(creates[0].args[2]).toMatchObject({ id: newId, afterCardId: 'c3' });
  });

  it('removes a card, and Undo brings it back at its place with its schedule', async () => {
    const user = userEvent.setup();
    seed();
    const before = fake.current.cardsOf(DECK)[1];
    renderEdit();
    await ready();
    await user.click(row('c2').getByTestId('row-remove'));
    expect(rowIds()).toEqual(['c1', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c3']));
    expect(mutations()).toEqual([{ name: 'cards.remove', args: ['c2'] }]);

    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3']));
    await saved();
    const create = fake.current.callsTo('cards.create');
    expect(create).toHaveLength(1);
    expect(create[0].args).toEqual([DECK, { question: 'Q2', answer: 'A2', citation: null }, { id: 'c2', afterCardId: 'c1' }]);
    expect(fake.current.cardsOf(DECK)[1]).toMatchObject({
      id: 'c2',
      question: 'Q2',
      answer: 'A2',
      nextDue: before.nextDue,
      interval: before.interval,
      repetitions: before.repetitions,
      easeFactor: before.easeFactor,
    });
  });

  it('moves cards up and down with one order call each, and keeps the ends disabled', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    expect(row('c1').getByTestId('row-up')).toBeDisabled();
    expect(row('c3').getByTestId('row-down')).toBeDisabled();
    await user.click(row('c1').getByTestId('row-down'));
    expect(rowIds()).toEqual(['c2', 'c1', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(['c2', 'c1', 'c3']));
    await user.click(row('c3').getByTestId('row-up'));
    await waitFor(() => expect(storeIds()).toEqual(['c2', 'c3', 'c1']));
    await saved();
    expect(mutations().map((call) => call.name)).toEqual(['cards.setOrder', 'cards.setOrder']);
    expect(mutations()[1].args).toEqual([DECK, ['c2', 'c3', 'c1']]);

    await user.click(screen.getByTestId('edit-undo'));
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3']));
  });

  it('shuffles the deck in one step that Undo reverses exactly', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.click(screen.getByTestId('edit-shuffle'));
    const shuffled = rowIds();
    expect(shuffled).not.toEqual(['c1', 'c2', 'c3']);
    expect([...shuffled].sort()).toEqual(['c1', 'c2', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(shuffled));
    await saved();
    expect(mutations()).toEqual([{ name: 'cards.setOrder', args: [DECK, shuffled] }]);
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3']));
    await user.click(screen.getByTestId('edit-redo'));
    expect(rowIds()).toEqual(shuffled);
  });

  it('changes category and tags through the deck', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.selectOptions(screen.getByTestId('deck-category-select'), 'math');
    await user.type(screen.getByTestId('deck-tags-input'), 'week 3{Enter}');
    await waitFor(() => expect(fake.current.deck(DECK)).toMatchObject({ category: 'math', tags: ['exam', 'week 3'] }));
    await user.click(screen.getAllByTestId('deck-tags-input-remove')[0]);
    await waitFor(() => expect(fake.current.deck(DECK)?.tags).toEqual(['week 3']));
    await user.selectOptions(screen.getByTestId('deck-category-select'), '');
    await waitFor(() => expect(fake.current.deck(DECK)?.category).toBeNull());
    await saved();
    expect(mutations().every((call) => call.name === 'decks.update')).toBe(true);
  });

  it('undoes and redoes from the keyboard, also while a field has the focus', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.click(row('c3').getByTestId('row-remove'));
    expect(rowIds()).toEqual(['c1', 'c2']);
    await user.click(row('c1').getByTestId('card-question-input'));
    await user.keyboard('{Control>}z{/Control}');
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    expect(rowIds()).toEqual(['c1', 'c2']);
    await user.keyboard('{Meta>}z{/Meta}');
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    await user.keyboard('{Control>}y{/Control}');
    expect(rowIds()).toEqual(['c1', 'c2']);
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2']));
  });

  it('is exact after a long run of mixed edits: the store equals the screen, and undoing everything gives the original deck back', async () => {
    const user = userEvent.setup();
    seed();
    const original = fake.current.cardsOf(DECK);
    renderEdit(DECK, true);
    await ready();

    await user.click(row('c1').getByTestId('row-down'));
    await user.type(row('c3').getByTestId('card-question-input'), '?');
    await user.click(row('c2').getByTestId('row-remove'));
    await user.click(screen.getByTestId('edit-add'));
    await user.keyboard('Fresh');
    await user.click(screen.getByTestId('edit-shuffle'));
    await user.clear(screen.getByTestId('deck-name-input'));
    await user.type(screen.getByTestId('deck-name-input'), 'Renamed');
    await user.click(row('c1').getByTestId('row-remove'));
    await saved();

    const onScreen = rows().map((element) => ({
      id: element.getAttribute('data-card-id'),
      question: (within(element).getByTestId('card-question-input') as HTMLTextAreaElement).value,
      answer: (within(element).getByTestId('card-answer-input') as HTMLTextAreaElement).value,
    }));
    expect(fake.current.cardsOf(DECK).map(({ id, question, answer }) => ({ id, question, answer }))).toEqual(onScreen);
    expect(fake.current.deck(DECK)?.name).toBe('Renamed');

    while (!(screen.getByTestId('edit-undo') as HTMLButtonElement).disabled) {
      await user.click(screen.getByTestId('edit-undo'));
    }
    await saved();
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3']));
    expect(fake.current.deck(DECK)?.name).toBe('Biology');
    const restored = fake.current.cardsOf(DECK);
    expect(restored.map(({ id, question, answer, nextDue, interval, repetitions }) => ({ id, question, answer, nextDue, interval, repetitions }))).toEqual(
      original.map(({ id, question, answer, nextDue, interval, repetitions }) => ({ id, question, answer, nextDue, interval, repetitions })),
    );
  });

  it('restores the editor and its undo history after a reload', async () => {
    const user = userEvent.setup();
    seed();
    const first = renderEdit();
    await ready();
    await user.click(row('c2').getByTestId('row-remove'));
    await user.type(row('c1').getByTestId('card-question-input'), ' v2');
    await user.tab();
    await saved();
    expect(fake.current.drafts.has(deckEditDraftKey(DECK))).toBe(true);

    // a reload: the page and everything in memory are gone, the draft is not
    first.unmount();
    resetDeckEditorSessions();
    renderEdit();
    await ready();
    expect(rowIds()).toEqual(['c1', 'c3']);
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1 v2');
    expect(screen.getByTestId('edit-undo')).toBeEnabled();

    await user.click(screen.getByTestId('edit-undo'));
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1');
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(['c1', 'c2', 'c3']);
    expect(screen.getByTestId('edit-undo')).toBeDisabled();
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2', 'c3']));
    expect(fake.current.cardsOf(DECK)[0].question).toBe('Q1');
    expect(fake.current.cardsOf(DECK)[1]).toMatchObject({ id: 'c2', nextDue: DUE });
    await user.click(screen.getByTestId('edit-redo'));
    expect(rowIds()).toEqual(['c1', 'c3']);
  });

  it('restores text that was typed but not yet committed when the tab went away', async () => {
    const user = userEvent.setup();
    seed();
    const first = renderEdit();
    await ready();
    await user.type(row('c3').getByTestId('card-answer-input'), ' unfinished');
    await waitFor(() => expect(JSON.stringify(fake.current.drafts.get(deckEditDraftKey(DECK)))).toContain('A3 unfinished'));
    // a crash: no blur, no unmount handlers
    resetDeckEditorSessions();
    first.unmount();

    renderEdit();
    await ready();
    expect(row('c3').getByTestId('card-answer-input')).toHaveValue('A3 unfinished');
    await waitFor(() => expect(fake.current.cardsOf(DECK)[2].answer).toBe('A3 unfinished'));
    await user.click(screen.getByTestId('edit-undo'));
    expect(row('c3').getByTestId('card-answer-input')).toHaveValue('A3');
  });

  it('takes in changes from another device without losing the undo history', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.click(row('c3').getByTestId('row-remove'));
    await saved();

    act(() => {
      fake.current.remote.updateCard('c1', { question: 'Q1 from the phone' });
      fake.current.remote.updateDeck(DECK, { name: 'Biology (phone)' });
      fake.current.remote.addCard(DECK, { id: 'c9', question: 'Phone card', answer: 'Phone answer' });
    });
    await waitFor(() => expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1 from the phone'));
    expect(screen.getByTestId('deck-name-input')).toHaveValue('Biology (phone)');
    expect(rowIds()).toEqual(['c1', 'c2', 'c9']);
    await saved();
    // merging is not an edit: nothing is written back
    expect(mutations()).toEqual([{ name: 'cards.remove', args: ['c3'] }]);

    // the removal can still be undone, and the phone's changes stay
    expect(screen.getByTestId('edit-undo')).toBeEnabled();
    await user.click(screen.getByTestId('edit-undo'));
    await waitFor(() => expect(storeIds()).toContain('c3'));
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1 from the phone');
    expect(rowIds()).toContain('c9');
    expect(fake.current.deck(DECK)?.name).toBe('Biology (phone)');
  });

  it('never replaces what is being typed with a change from another device', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    const question = row('c1').getByTestId('card-question-input');
    await user.type(question, ' mine');
    act(() => {
      fake.current.remote.updateCard('c1', { question: 'Theirs' });
      fake.current.remote.updateCard('c2', { question: 'Q2 theirs' });
    });
    await waitFor(() => expect(row('c2').getByTestId('card-question-input')).toHaveValue('Q2 theirs'));
    expect(row('c1').getByTestId('card-question-input')).toHaveValue('Q1 mine');
    await user.type(row('c1').getByTestId('card-question-input'), '!');
    await user.tab();
    await waitFor(() => expect(fake.current.cardsOf(DECK)[0].question).toBe('Q1 mine!'));
    expect(fake.current.cardsOf(DECK)[1].question).toBe('Q2 theirs');
  });

  it('shows "Saving…" while a change is on its way and reports a failure without losing the change', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    fake.current.failNextCall('cards.remove', new Error('The device storage is full'));
    await user.click(row('c3').getByTestId('row-remove'));
    await waitFor(() => expect(screen.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'error'));
    expect(rowIds()).toEqual(['c1', 'c2']);
    expect(storeIds()).toEqual(['c1', 'c2', 'c3']);
    await user.click(screen.getByRole('button', { name: 'Retry now' }));
    await waitFor(() => expect(storeIds()).toEqual(['c1', 'c2']));
    await saved();
  });

  it('marks cards that have copies to review', async () => {
    fake.current.seedDeck({
      id: DECK,
      name: 'Biology',
      cards: [
        { id: 'c1', question: 'Q1', answer: 'A1', conflictId: 'conflict-1' },
        { id: 'c2', question: 'Q2', answer: 'A2' },
      ],
    });
    renderEdit();
    await ready();
    expect(row('c1').getByTestId('card-to-review')).toHaveTextContent('to review');
    expect(row('c2').queryByTestId('card-to-review')).not.toBeInTheDocument();
  });

  it('finishes with Done: everything saved, the draft gone, back at the list', async () => {
    const user = userEvent.setup();
    seed();
    renderEdit();
    await ready();
    await user.type(row('c1').getByTestId('card-question-input'), ' final');
    await user.click(screen.getByTestId('edit-done'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/flashcards'));
    expect(fake.current.cardsOf(DECK)[0].question).toBe('Q1 final');
    expect(fake.current.drafts.has(deckEditDraftKey(DECK))).toBe(false);
  });

  it('keeps saving after the page was left mid-typing', async () => {
    const user = userEvent.setup();
    seed();
    const view = renderEdit();
    await ready();
    await user.type(row('c1').getByTestId('card-answer-input'), ' typed and left');
    view.unmount();
    await waitFor(() => expect(fake.current.cardsOf(DECK)[0].answer).toBe('A1 typed and left'));
  });

  it('says so when the deck is not on this device', async () => {
    renderEdit('nowhere');
    expect(await screen.findByTestId('edit-missing')).toBeInTheDocument();
  });
});
