import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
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

import { FlashcardStudyPage } from '../FlashcardStudyPage';
import { studyDraftKey, type StudyDraft } from '@/components/flashcards/study/studySession';

const PAST = new Date(Date.now() - 86_400_000).toISOString();
const FUTURE = new Date(Date.now() + 3 * 86_400_000).toISOString();

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderStudy(deckId: string, strict = false) {
  const tree = (
    <MemoryRouter initialEntries={[`/flashcards/${deckId}/study`]}>
      <Routes>
        <Route path="/flashcards/:id/study" element={<FlashcardStudyPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const seedThree = () =>
  fake.current.seedDeck({
    id: 'deck-1',
    name: 'Biology',
    cards: [
      { id: 'c1', question: 'Question one', answer: 'Answer one' },
      { id: 'c2', question: 'Question two', answer: 'Answer two', nextDue: PAST },
      { id: 'c3', question: 'Question three', answer: 'Answer three', nextDue: FUTURE },
    ],
  });

const shownCard = () => screen.getByTestId('study-card');
const draftOf = (deckId: string) => fake.current.drafts.get(studyDraftKey(deckId)) as StudyDraft | undefined;

beforeEach(() => {
  fake.current.reset();
  toast.error.mockReset();
});

describe('FlashcardStudyPage', () => {
  it('starts on the first due card at once, question side up, and leaves out cards that are not due', async () => {
    const deckId = seedThree();
    renderStudy(deckId);
    await screen.findByTestId('study-card');
    expect(shownCard()).toHaveAttribute('data-card-id', 'c1');
    expect(shownCard()).toHaveAttribute('data-side', 'front');
    expect(screen.getByTestId('study-question')).toHaveTextContent('Question one');
    expect(screen.getByTestId('study-progress')).toHaveTextContent('1 / 2');
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-scope', JSON.stringify({ deckId }));
    expect(draftOf(deckId)).toMatchObject({ phase: 'studying', queue: ['c1', 'c2'], practice: false });
  });

  it('never has the answer in the page while the question side is up', async () => {
    const deckId = seedThree();
    renderStudy(deckId);
    await screen.findByTestId('study-card');
    expect(screen.queryByText('Answer one')).not.toBeInTheDocument();
    expect(screen.queryByText('Answer two')).not.toBeInTheDocument();
    // no rating before the answer has been seen
    expect(screen.queryByTestId('study-rate-3')).not.toBeInTheDocument();
  });

  it('saves each rating through sync immediately and advances without showing the next answer', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    expect(shownCard()).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('study-answer')).toHaveTextContent('Answer one');

    await user.click(screen.getByTestId('study-rate-5'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    expect(fake.current.callsTo('cards.review')).toEqual([{ name: 'cards.review', args: ['c1', 5] }]);
    // the next card arrives front side up: its answer is not in the page at any point
    expect(shownCard()).toHaveAttribute('data-side', 'front');
    expect(screen.queryByTestId('study-answer')).not.toBeInTheDocument();
    expect(screen.queryByText('Answer two')).not.toBeInTheDocument();
    expect(screen.getByTestId('study-progress')).toHaveTextContent('2 / 2');
    // the schedule moved
    expect(fake.current.cardsOf(deckId).find((card) => card.id === 'c1')?.nextDue).not.toBeNull();
  });

  it('offers the four ratings as qualities 0, 1, 3 and 5', async () => {
    const user = userEvent.setup();
    renderStudy(seedThree());
    await user.click(await screen.findByTestId('study-flip'));
    for (const quality of [0, 1, 3, 5]) expect(screen.getByTestId(`study-rate-${quality}`)).toBeEnabled();
  });

  it('records the finished session exactly once, shows the results and clears the draft and the resume item', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId, true);
    await user.click(await screen.findByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-5'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    expect(fake.current.resumeItems()).toMatchObject([{ kind: 'flashcards', id: deckId, title: 'Biology', detail: 'Card 2 of 2', href: `/flashcards/${deckId}/study` }]);
    await user.click(screen.getByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-0'));

    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    expect(screen.getByTestId('study-result-reviewed')).toHaveTextContent('2');
    expect(screen.getByTestId('study-result-easy')).toHaveTextContent('1');
    expect(screen.getByTestId('study-result-practice')).toHaveTextContent('1');
    await waitFor(() => expect(draftOf(deckId)).toBeUndefined());
    const completions = fake.current.callsTo('sessions.completeFlashcards');
    expect(completions).toHaveLength(1);
    expect(completions[0].args[0]).toMatchObject({ deckId, cardIds: ['c1', 'c2'], correctAnswers: 1 });
    expect(fake.current.callsTo('cards.review')).toHaveLength(2);
    expect(fake.current.resumeItems()).toEqual([]);
    // the results stay on screen after the draft is gone
    expect(screen.getByTestId('study-complete')).toBeInTheDocument();
  });

  it('does not record a finished session again when the page is opened again before the record was cleared', async () => {
    const deckId = seedThree();
    const finished: StudyDraft = {
      v: 1,
      phase: 'complete',
      sessionId: 'session-reload',
      practice: false,
      queue: ['c1', 'c2'],
      index: 2,
      side: 'front',
      ratings: [
        { cardId: 'c1', quality: 3 },
        { cardId: 'c2', quality: 3 },
      ],
      startTime: PAST,
      endTime: PAST,
    };
    fake.current.drafts.set(studyDraftKey(deckId), finished);
    const first = renderStudy(deckId, true);
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    await waitFor(() => expect(fake.current.callsTo('sessions.completeFlashcards')).toHaveLength(1));
    first.unmount();

    // the same finished session shows up once more (a reload that raced the clearing)
    fake.current.drafts.set(studyDraftKey(deckId), finished);
    renderStudy(deckId, true);
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    // …and is cleared, not recorded a second time
    await waitFor(() => expect(draftOf(deckId)).toBeUndefined());
    expect(fake.current.callsTo('sessions.completeFlashcards')).toHaveLength(1);
    expect(fake.current.callsTo('cards.review')).toHaveLength(0);

    // "Keep studying" goes on to what is due
    await userEvent.setup().click(screen.getByTestId('study-again'));
    await waitFor(() => expect(screen.getByTestId('study-card')).toHaveAttribute('data-card-id', 'c1'));
    expect(fake.current.callsTo('sessions.completeFlashcards')).toHaveLength(1);
  });

  it('comes back to the same card on the same side after leaving the page', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    const first = renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-3'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    await user.click(screen.getByTestId('study-flip'));
    expect(shownCard()).toHaveAttribute('data-side', 'back');
    first.unmount();

    renderStudy(deckId);
    await screen.findByTestId('study-card');
    expect(shownCard()).toHaveAttribute('data-card-id', 'c2');
    expect(shownCard()).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('study-answer')).toHaveTextContent('Answer two');
    expect(screen.getByTestId('study-progress')).toHaveTextContent('2 / 2');
    expect(fake.current.callsTo('cards.review')).toHaveLength(1);
  });

  it('does not ask for a card again when its rating was saved but the tab died before the session noted it', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    const started = Date.now() - 60_000;
    // the session as the crash left it: still on c1, nothing rated …
    fake.current.drafts.set(studyDraftKey(deckId), {
      v: 1,
      phase: 'studying',
      sessionId: 'session-crash',
      practice: false,
      queue: ['c1', 'c2'],
      index: 0,
      side: 'back',
      ratings: [],
      startTime: new Date(started).toISOString(),
      endTime: null,
    } satisfies StudyDraft);
    // … although c1's review did reach the device
    fake.current.remote.updateCard('c1', { lastReviewed: new Date(started + 30_000).toISOString(), repetitions: 1, interval: 1, nextDue: FUTURE });

    renderStudy(deckId);
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    expect(shownCard()).toHaveAttribute('data-side', 'front');
    expect(draftOf(deckId)?.ratings).toEqual([{ cardId: 'c1', quality: 3 }]);
    expect(fake.current.callsTo('cards.review')).toHaveLength(0);

    await user.click(screen.getByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-5'));
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    expect(fake.current.callsTo('cards.review')).toEqual([{ name: 'cards.review', args: ['c2', 5] }]);
    expect(fake.current.callsTo('sessions.completeFlashcards')[0].args[0]).toMatchObject({ cardIds: ['c1', 'c2'], correctAnswers: 2 });
  });

  it('keeps the button that was pressed, not a guess, in a normal session', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-5'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    await user.click(screen.getByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-1'));
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    expect(screen.getByTestId('study-result-easy')).toHaveTextContent('1');
    expect(screen.getByTestId('study-result-good')).toHaveTextContent('0');
    expect(screen.getByTestId('study-result-practice')).toHaveTextContent('1');
    expect(fake.current.callsTo('cards.review').map((call) => call.args)).toEqual([
      ['c1', 5],
      ['c2', 1],
    ]);
  });

  it('shows nothing — in particular no "no cards" message — until the saved session has been read', async () => {
    const deckId = seedThree();
    renderStudy(deckId);
    // first paint: the draft is not ready yet
    expect(screen.getByTestId('study-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('study-empty')).not.toBeInTheDocument();
    expect(screen.queryByTestId('study-caught-up')).not.toBeInTheDocument();
    expect(screen.queryByText(/no cards/i)).not.toBeInTheDocument();
    await screen.findByTestId('study-card');
    expect(screen.queryByTestId('study-empty')).not.toBeInTheDocument();
  });

  it('says "All caught up" with the next due time when nothing is due, and practice changes no schedule', async () => {
    const user = userEvent.setup();
    const deckId = fake.current.seedDeck({
      id: 'deck-2',
      name: 'History',
      cards: [
        { id: 'h1', question: 'Q1', answer: 'A1', nextDue: FUTURE, interval: 3, repetitions: 2 },
        { id: 'h2', question: 'Q2', answer: 'A2', nextDue: FUTURE, interval: 3, repetitions: 2 },
      ],
    });
    const before = fake.current.cardsOf(deckId);
    renderStudy(deckId);
    expect(await screen.findByTestId('study-caught-up')).toHaveTextContent('All caught up');
    expect(screen.getByTestId('study-next-due')).toHaveTextContent(/next card is due/i);
    expect(screen.queryByTestId('study-card')).not.toBeInTheDocument();
    expect(draftOf(deckId)).toBeUndefined();

    await user.click(screen.getByTestId('practice-anyway'));
    await screen.findByTestId('study-card');
    expect(screen.getByTestId('study-practice-note')).toBeInTheDocument();
    for (const quality of [0, 5]) {
      await user.click(screen.getByTestId('study-flip'));
      await user.click(screen.getByTestId(`study-rate-${quality}`));
    }
    expect(await screen.findByTestId('study-complete')).toHaveTextContent(/practice complete/i);
    expect(fake.current.callsTo('cards.review')).toHaveLength(0);
    expect(fake.current.cardsOf(deckId)).toEqual(before);
    await waitFor(() => expect(draftOf(deckId)).toBeUndefined());
  });

  it('keeps a finished session whose record failed, and records it once when asked again', async () => {
    const user = userEvent.setup();
    const deckId = fake.current.seedDeck({ id: 'deck-4', name: 'One', cards: [{ id: 'o1', question: 'Q', answer: 'A' }] });
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    fake.current.failNextCall('sessions.completeFlashcards', new Error('The device storage is full'));
    await user.click(screen.getByTestId('study-rate-5'));
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The device storage is full'));
    expect(draftOf(deckId)).toMatchObject({ phase: 'complete' });

    await user.click(screen.getByTestId('study-again'));
    await waitFor(() => expect(draftOf(deckId)).toBeUndefined());
    expect(fake.current.callsTo('sessions.completeFlashcards')).toHaveLength(2); // one failed, one recorded
    expect(await screen.findByTestId('study-caught-up')).toBeInTheDocument();
  });

  it('keeps the card and says so when a rating could not be saved', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    fake.current.failNextCall('cards.review', new Error('The device storage is full'));
    await user.click(screen.getByTestId('study-rate-3'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The device storage is full'));
    expect(shownCard()).toHaveAttribute('data-card-id', 'c1');
    expect(draftOf(deckId)?.ratings).toEqual([]);
    // the same rating can be given again
    await user.click(screen.getByTestId('study-rate-3'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    expect(draftOf(deckId)?.ratings).toEqual([{ cardId: 'c1', quality: 3 }]);
  });

  it('steps over a card that was deleted on another device mid-session', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId);
    await screen.findByTestId('study-card');
    act(() => fake.current.remote.removeCard('c1'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    await user.click(screen.getByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-3'));
    expect(await screen.findByTestId('study-complete')).toBeInTheDocument();
    expect(fake.current.callsTo('sessions.completeFlashcards')[0].args[0]).toMatchObject({ cardIds: ['c2'] });
  });

  it('works offline exactly the same', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    fake.current.setOnline(false);
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-flip'));
    await user.click(screen.getByTestId('study-rate-3'));
    await waitFor(() => expect(shownCard()).toHaveAttribute('data-card-id', 'c2'));
    expect(fake.current.callsTo('cards.review')).toHaveLength(1);
  });

  it('explains an empty deck and a deck that is not on this device', async () => {
    const empty = fake.current.seedDeck({ id: 'deck-3', name: 'Empty' });
    const first = renderStudy(empty);
    expect(await screen.findByTestId('study-empty')).toHaveTextContent('no cards yet');
    first.unmount();
    renderStudy('missing-deck');
    expect(await screen.findByTestId('study-missing')).toBeInTheDocument();
  });

  it('leaves with the place kept', async () => {
    const user = userEvent.setup();
    const deckId = seedThree();
    renderStudy(deckId);
    await user.click(await screen.findByTestId('study-close'));
    expect(screen.getByTestId('location')).toHaveTextContent('/flashcards');
    expect(draftOf(deckId)).toMatchObject({ phase: 'studying', index: 0 });
    expect(fake.current.resumeItems()).toHaveLength(1);
  });
});
