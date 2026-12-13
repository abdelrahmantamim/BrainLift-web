/**
 * The flashcard screens on the real offline engine: real IndexedDB
 * (fake-indexeddb), the real client behind `@/sync`, and the server's own
 * in-memory sync server behind a network link the test can cut. Nothing in
 * `@/sync` is mocked, and nothing here touches a real network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { sync } from '@/sync';
import type { Card, Deck } from '@/sync';
import { syncClient } from '@/sync/client';
import type { Engine } from '@/sync/engine';
import { FakeBrowser, FakeTab, Link, USER_A, createMemorySyncServer, openDevice, settle, type Device, type MemorySyncServer } from '@/sync/__tests__/harness';
import { deckEditDraftKey, resetDeckEditorSessions } from '@/components/flashcards/editor/DeckEditorSession';
import { studyDraftKey } from '@/components/flashcards/study/studySession';
import { FlashcardsPage } from './FlashcardsPage';
import { FlashcardCreatePage } from './FlashcardCreatePage';
import { FlashcardEditPage } from './FlashcardEditPage';
import { FlashcardStudyPage } from './FlashcardStudyPage';
import { FlashcardReviewPage } from './FlashcardReviewPage';

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/** A tab whose timers are real, so a draft becomes durable without the test moving a clock. */
class LiveTab extends FakeTab {
  setTimeout = (fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms);
  clearTimeout = (handle: unknown): void => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  };
}

interface ClientInternals {
  engine: Engine | null;
  wanted: string | null;
  startPromise: Promise<void> | null;
  unbridge: Array<() => void>;
}
const internals = syncClient as unknown as ClientInternals;

let server: MemorySyncServer;
let browser: FakeBrowser;
let tab: LiveTab;
let link: Link;
let online = true;

const engine = (): Engine => {
  if (!internals.engine) throw new Error('The sync client has no engine');
  return internals.engine;
};

async function openApp(): Promise<void> {
  tab = new LiveTab(browser);
  link = new Link(server, () => USER_A);
  link.mode = online ? 'up' : 'down';
  syncClient.configure({ transport: link, platform: tab, idbFactory: browser.idb, deviceId: 'device-ui', deviceLabel: 'Flashcard screens', autoSync: false });
  await sync.start(USER_A);
}

/**
 * What reloading the page does: everything in memory is gone, IndexedDB is
 * not, and nothing gets the chance to tidy up. The browser does announce that
 * the page is being hidden, which is when drafts are flushed.
 */
async function reloadApp(): Promise<void> {
  await settle();
  tab.fire('hidden');
  await engine().drafts.flush();
  tab.detachAll();
  browser.crashTab(tab);
  internals.unbridge.forEach((off) => off());
  internals.unbridge = [];
  internals.engine = null;
  internals.wanted = null;
  internals.startPromise = null;
  resetDeckEditorSessions();
  await openApp();
}

async function setOnline(value: boolean): Promise<void> {
  online = value;
  browser.online = value;
  link.mode = value ? 'up' : 'down';
  await act(async () => {
    tab.fire(value ? 'online' : 'offline');
  });
}

const syncNow = () =>
  act(async () => {
    await engine().syncNow();
  });

const serverState = () => server._state.users.get(USER_A);
const serverDecks = () => [...(serverState()?.entities.deck.values() ?? [])].map((record) => record.data);
const serverCards = () => [...(serverState()?.entities.card.values() ?? [])].map((record) => record.data);

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/flashcards" element={<FlashcardsPage />} />
        <Route path="/flashcards/create/manual" element={<FlashcardCreatePage />} />
        <Route path="/flashcards/:id/edit" element={<FlashcardEditPage />} />
        <Route path="/flashcards/:id/study" element={<FlashcardStudyPage />} />
        <Route path="/flashcards/:id/review" element={<FlashcardReviewPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const WAIT = { timeout: 4000 };
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const rows = () => screen.queryAllByTestId('edit-row');
const rowIds = () => rows().map((row) => row.getAttribute('data-card-id'));
const row = (cardId: string) => {
  const found = rows().find((element) => element.getAttribute('data-card-id') === cardId);
  if (!found) throw new Error(`no row for ${cardId}`);
  return within(found);
};
const saved = () => waitFor(() => expect(screen.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved'), WAIT);
const localCards = (deckId: string): Promise<Card[]> => sync.cards.list(deckId);
const schedule = ({ id, nextDue, interval, repetitions, easeFactor }: Card) => ({ id, nextDue, interval, repetitions, easeFactor });

async function seedDeck(): Promise<{ deck: Deck; cards: Card[] }> {
  const deck = await sync.decks.create({
    name: 'Biology',
    category: 'science',
    tags: ['exam'],
    cards: [
      { question: 'Q1', answer: 'A1' },
      { question: 'Q2', answer: 'A2' },
      { question: 'Q3', answer: 'A3' },
    ],
  });
  await engine().syncNow();
  return { deck, cards: await localCards(deck.id) };
}

async function rateShownCard(quality: 0 | 1 | 3 | 5): Promise<void> {
  const before = screen.getByTestId('study-card').getAttribute('data-card-id');
  click('study-flip');
  await waitFor(() => expect(screen.getByTestId('study-card')).toHaveAttribute('data-side', 'back'), WAIT);
  click(`study-rate-${quality}`);
  await waitFor(() => {
    const card = screen.queryByTestId('study-card');
    expect(card === null || card.getAttribute('data-card-id') !== before).toBe(true);
  }, WAIT);
}

/**
 * The engine saves and syncs in the background, so the screens re-render at
 * moments no test action caused. That is the behaviour under test, not a
 * missing `act()`; React is told not to warn about it in this file.
 */
const reactEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let actEnvironmentBefore: boolean | undefined;

describe('flashcard screens on the real offline engine', () => {
  beforeEach(async () => {
    actEnvironmentBefore = reactEnvironment.IS_REACT_ACT_ENVIRONMENT;
    reactEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    online = true;
    server = createMemorySyncServer();
    browser = new FakeBrowser();
    // The screens read the wall clock for "is it due"; the engine reads the tab's.
    browser.clock.now = Date.now();
    resetDeckEditorSessions();
    await openApp();
  });

  afterEach(async () => {
    resetDeckEditorSessions();
    await sync.stop({ flushTimeoutMs: 0 });
    syncClient.configure({});
    reactEnvironment.IS_REACT_ACT_ENVIRONMENT = actEnvironmentBefore;
  });

  it('a deck is written, edited and studied offline without asking the network for anything, then reaches the server', async () => {
    await setOnline(false);

    // write it
    const create = renderAt('/flashcards/create/manual');
    type(await screen.findByTestId('deck-name-input', undefined, WAIT), 'Offline deck');
    const createRows = screen.getAllByTestId('create-row');
    type(within(createRows[0]).getByTestId('card-question-input'), 'Q1');
    type(within(createRows[0]).getByTestId('card-answer-input'), 'A1');
    type(within(createRows[1]).getByTestId('card-question-input'), 'Q2');
    type(within(createRows[1]).getByTestId('card-answer-input'), 'A2');
    click('create-deck-save');

    // saving lands on the list: listed, marked as saved on this device, everything due
    const list = create;
    await screen.findByTestId('flashcards-page', undefined, WAIT);
    const card = await screen.findByTestId('deck-card', undefined, WAIT);
    const deckId = card.getAttribute('data-deck-id') as string;
    expect(within(card).getByTestId('deck-name')).toHaveTextContent('Offline deck');
    expect(within(card).getByTestId('deck-pending')).toHaveTextContent('Saved on this device');
    expect(within(card).getByTestId('deck-due')).toHaveTextContent('2 due');
    list.unmount();

    // edit it: add a card, remove one and take that back
    const edit = renderAt(`/flashcards/${deckId}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    const [first, second] = rowIds() as string[];
    click('edit-add');
    const added = rowIds()[2] as string;
    type(row(added).getByTestId('card-question-input'), 'Q3');
    type(row(added).getByTestId('card-answer-input'), 'A3');
    fireEvent.blur(row(added).getByTestId('card-answer-input'));
    await waitFor(async () => expect((await localCards(deckId)).map((c) => c.id)).toEqual([first, second, added]), WAIT);
    fireEvent.click(row(first).getByTestId('row-remove'));
    await waitFor(async () => expect((await localCards(deckId)).map((c) => c.id)).toEqual([second, added]), WAIT);
    click('edit-undo');
    await waitFor(async () => expect((await localCards(deckId)).map((c) => c.id)).toEqual([first, second, added]), WAIT);
    await saved();
    expect((await localCards(deckId)).map((c) => [c.question, c.answer])).toEqual([
      ['Q1', 'A1'],
      ['Q2', 'A2'],
      ['Q3', 'A3'],
    ]);
    edit.unmount();

    // study it
    const study = renderAt(`/flashcards/${deckId}/study`);
    await screen.findByTestId('study-card', undefined, WAIT);
    expect(screen.getByTestId('study-progress')).toHaveTextContent('1 / 3');
    await rateShownCard(5);
    await rateShownCard(3);
    await rateShownCard(0);
    expect(await screen.findByTestId('study-complete', undefined, WAIT)).toBeInTheDocument();
    expect(screen.getByTestId('study-result-reviewed')).toHaveTextContent('3');
    expect((await localCards(deckId)).every((c) => c.nextDue !== null && c.lastReviewed !== null)).toBe(true);
    await waitFor(async () => expect(await sync.drafts.get(studyDraftKey(deckId))).toBeUndefined(), WAIT);
    study.unmount();

    // none of it reached, or waited for, the server
    expect(link.pushes).toHaveLength(0);
    expect(serverDecks()).toHaveLength(0);

    // back online: one sync carries everything
    await setOnline(true);
    await syncNow();
    expect(serverDecks().map((deck) => deck.name)).toEqual(['Offline deck']);
    expect(serverCards().map((c) => c.question).sort()).toEqual(['Q1', 'Q2', 'Q3']);
    expect(serverState()?.reviewLog).toHaveLength(3);
    expect(server._state.effects.sessions).toHaveLength(1);
    expect(server._state.effects.sessions[0]).toMatchObject({ deckId });

    renderAt('/flashcards');
    const synced = await screen.findByTestId('deck-card', undefined, WAIT);
    await waitFor(() => expect(within(synced).queryByTestId('deck-pending')).not.toBeInTheDocument(), WAIT);
  });

  it('undoing a removal brings the card back at its place with its schedule, here and on the server', async () => {
    const { deck, cards } = await seedDeck();
    const reviewed = await sync.cards.review(cards[1].id, 5);
    await engine().syncNow();
    expect(reviewed.nextDue).not.toBeNull();

    renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    fireEvent.click(row(cards[1].id).getByTestId('row-remove'));
    await saved();
    await syncNow();
    expect(serverCards().map((c) => c.question).sort()).toEqual(['Q1', 'Q3']);

    click('edit-undo');
    await waitFor(async () => expect((await localCards(deck.id)).map((c) => c.id)).toEqual(cards.map((c) => c.id)), WAIT);
    await saved();
    const restored = (await localCards(deck.id))[1];
    expect(schedule(restored)).toEqual(schedule(reviewed));
    expect(restored).toMatchObject({ question: 'Q2', answer: 'A2' });

    await syncNow();
    const onServer = serverCards().find((c) => c.question === 'Q2');
    expect(onServer).toMatchObject({ nextDue: reviewed.nextDue, interval: reviewed.interval, repetitions: reviewed.repetitions });
    // and it stays that way once the server's answer has come back
    expect(schedule((await localCards(deck.id))[1])).toEqual(schedule(reviewed));
    expect(rowIds()).toEqual(cards.map((c) => c.id));
  });

  it('reorder, shuffle and undo keep the screen, the device and the server in the same order', async () => {
    const { deck, cards } = await seedDeck();
    const ids = cards.map((c) => c.id);
    renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);

    fireEvent.click(row(ids[0]).getByTestId('row-down'));
    await waitFor(async () => expect((await localCards(deck.id)).map((c) => c.id)).toEqual([ids[1], ids[0], ids[2]]), WAIT);
    click('edit-shuffle');
    await saved();
    const shuffled = rowIds();
    expect((await localCards(deck.id)).map((c) => c.id)).toEqual(shuffled);
    await syncNow();
    const other: Device = await openDevice({ server });
    await other.engine.syncNow();
    expect(other.engine.liveCards(deck.id).data.map((c) => c.id)).toEqual(shuffled);

    click('edit-undo');
    click('edit-undo');
    expect(rowIds()).toEqual(ids);
    await waitFor(async () => expect((await localCards(deck.id)).map((c) => c.id)).toEqual(ids), WAIT);
    await saved();
    await syncNow();
    await other.engine.syncNow();
    expect(other.engine.liveCards(deck.id).data.map((c) => c.id)).toEqual(ids);
    await other.engine.stop({ flushTimeoutMs: 0 });
  });

  it('a change from another device appears in the open editor, keeps the undo history and never replaces what is being typed', async () => {
    const { deck, cards } = await seedDeck();
    const other: Device = await openDevice({ server });
    await other.engine.syncNow();

    renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    fireEvent.click(row(cards[2].id).getByTestId('row-remove'));
    await saved();
    await syncNow();

    // the student starts typing in card 1 …
    type(row(cards[0].id).getByTestId('card-answer-input'), 'A1 being typed');
    // … while the other device changes card 2 and the deck name
    await other.engine.syncNow();
    await other.engine.cards.update(cards[1].id, { question: 'Q2 from the phone' });
    await other.engine.decks.update(deck.id, { name: 'Biology (phone)' });
    await other.engine.syncNow();
    await syncNow();

    await waitFor(() => expect(row(cards[1].id).getByTestId('card-question-input')).toHaveValue('Q2 from the phone'), WAIT);
    expect(screen.getByTestId('deck-name-input')).toHaveValue('Biology (phone)');
    expect(row(cards[0].id).getByTestId('card-answer-input')).toHaveValue('A1 being typed');

    fireEvent.blur(row(cards[0].id).getByTestId('card-answer-input'));
    await waitFor(async () => expect((await localCards(deck.id))[0].answer).toBe('A1 being typed'), WAIT);
    await saved();

    // undo the typing, then the removal from before the phone's change
    click('edit-undo');
    expect(row(cards[0].id).getByTestId('card-answer-input')).toHaveValue('A1');
    click('edit-undo');
    await waitFor(async () => expect((await localCards(deck.id)).map((c) => c.id)).toEqual(cards.map((c) => c.id)), WAIT);
    await saved();
    const local = await localCards(deck.id);
    expect(local[1].question).toBe('Q2 from the phone');
    expect((await sync.decks.get(deck.id))?.name).toBe('Biology (phone)');
    await other.engine.stop({ flushTimeoutMs: 0 });
  });

  it('a reload returns to the same study card and side, and no rating is given twice', async () => {
    const { deck, cards } = await seedDeck();
    const first = renderAt(`/flashcards/${deck.id}/study`);
    await screen.findByTestId('study-card', undefined, WAIT);
    await rateShownCard(3);
    click('study-flip');
    await waitFor(() => expect(screen.getByTestId('study-card')).toHaveAttribute('data-side', 'back'), WAIT);
    expect(screen.getByTestId('study-card')).toHaveAttribute('data-card-id', cards[1].id);
    first.unmount();
    await reloadApp();

    renderAt(`/flashcards/${deck.id}/study`);
    // nothing — in particular no empty-deck message — before the saved session is back
    expect(screen.queryByTestId('study-empty')).not.toBeInTheDocument();
    expect(screen.queryByTestId('study-caught-up')).not.toBeInTheDocument();
    const shown = await screen.findByTestId('study-card', undefined, WAIT);
    expect(shown).toHaveAttribute('data-card-id', cards[1].id);
    expect(shown).toHaveAttribute('data-side', 'back');
    expect(screen.getByTestId('study-progress')).toHaveTextContent('2 / 3');

    click('study-rate-5');
    await waitFor(() => expect(screen.getByTestId('study-card')).toHaveAttribute('data-card-id', cards[2].id), WAIT);
    await rateShownCard(5);
    expect(await screen.findByTestId('study-complete', undefined, WAIT)).toBeInTheDocument();
    await syncNow();
    expect(serverState()?.reviewLog).toHaveLength(3);
    expect(new Set(serverState()?.reviewLog.map((entry) => entry.cardId)).size).toBe(3);
    expect(server._state.effects.sessions).toHaveLength(1);
  });

  it('a reload of the editor brings back the deck as it was being edited, with its undo history', async () => {
    const { deck, cards } = await seedDeck();
    const first = renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    fireEvent.click(row(cards[1].id).getByTestId('row-remove'));
    type(row(cards[0].id).getByTestId('card-question-input'), 'Q1 reworded');
    fireEvent.blur(row(cards[0].id).getByTestId('card-question-input'));
    await saved();
    // typed, and the tab is gone before the burst ended
    type(row(cards[2].id).getByTestId('card-answer-input'), 'A3 unfinished');
    await waitFor(async () => expect(JSON.stringify(await sync.drafts.get(deckEditDraftKey(deck.id)))).toContain('A3 unfinished'), WAIT);
    await reloadApp();
    first.unmount();

    renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    expect(rowIds()).toEqual([cards[0].id, cards[2].id]);
    expect(row(cards[0].id).getByTestId('card-question-input')).toHaveValue('Q1 reworded');
    expect(row(cards[2].id).getByTestId('card-answer-input')).toHaveValue('A3 unfinished');
    await waitFor(async () => expect((await localCards(deck.id))[1].answer).toBe('A3 unfinished'), WAIT);

    click('edit-undo');
    click('edit-undo');
    click('edit-undo');
    expect(screen.getByTestId('edit-undo')).toBeDisabled();
    await waitFor(async () => expect((await localCards(deck.id)).map((c) => [c.id, c.question, c.answer])).toEqual(cards.map((c) => [c.id, c.question, c.answer])), WAIT);
    await saved();
  });

  it('copies of a card edited on two devices show up as "to review" on the list and in the editor, with the banner', async () => {
    const { deck, cards } = await seedDeck();
    const other: Device = await openDevice({ server });
    await other.engine.syncNow();

    await sync.cards.update(cards[0].id, { question: 'Q1 edited here' });
    await other.engine.cards.update(cards[0].id, { question: 'Q1 edited on the phone' });
    await other.engine.syncNow();
    await engine().syncNow();
    await engine().syncNow();

    const list = renderAt('/flashcards');
    const card = await screen.findByTestId('deck-card', undefined, WAIT);
    await waitFor(() => expect(within(card).getByTestId('deck-to-review')).toBeInTheDocument(), WAIT);
    expect(screen.getByTestId('conflict-banner')).toBeInTheDocument();
    list.unmount();

    renderAt(`/flashcards/${deck.id}/edit`);
    await screen.findByTestId('deck-edit-page', undefined, WAIT);
    expect(screen.getByTestId('conflict-banner')).toBeInTheDocument();
    expect(row(cards[0].id).getByTestId('card-to-review')).toBeInTheDocument();
    expect(row(cards[1].id).queryByTestId('card-to-review')).not.toBeInTheDocument();
    await other.engine.stop({ flushTimeoutMs: 0 });
  });

  it('browsing all cards keeps its place over a reload and changes no schedule', async () => {
    const { deck, cards } = await seedDeck();
    const before = (await localCards(deck.id)).map(schedule);
    const first = renderAt(`/flashcards/${deck.id}/review`);
    await screen.findByTestId('study-card', undefined, WAIT);
    click('review-next');
    click('study-flip');
    await waitFor(() => expect(screen.getByTestId('study-card')).toHaveAttribute('data-side', 'back'), WAIT);
    first.unmount();
    await reloadApp();

    renderAt(`/flashcards/${deck.id}/review`);
    const shown = await screen.findByTestId('study-card', undefined, WAIT);
    expect(shown).toHaveAttribute('data-card-id', cards[1].id);
    expect(shown).toHaveAttribute('data-side', 'back');
    expect((await localCards(deck.id)).map(schedule)).toEqual(before);
    const pushes = link.pushes.length;
    await syncNow();
    expect(link.pushes.length).toBe(pushes);
  });
});
