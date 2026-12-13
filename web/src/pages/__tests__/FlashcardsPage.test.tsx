import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { FakeSync } from '@/components/flashcards/testing/fakeSync';
import type { SyncConflict } from '@/sync/contract';

const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
vi.mock('@/sync', async () => {
  const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
  fake.current = createFakeSync();
  return fake.current.module;
});
vi.mock('@/components/sync/ConflictBanner', () => ({
  ConflictBanner: ({ scope }: { scope: unknown }) => <div data-testid="conflict-banner" data-scope={JSON.stringify(scope)} />,
}));
vi.mock('@/components/common/ShareModal', () => ({
  ShareModal: ({ isOpen, contentId }: { isOpen: boolean; contentId?: string }) =>
    isOpen ? <div data-testid="share-modal" data-content-id={contentId} /> : null,
}));
const service = vi.hoisted(() => ({ importDeck: vi.fn(), generateFlashcards: vi.fn() }));
vi.mock('@/services/flashcard.service', async (original) => ({
  ...(await original<typeof import('@/services/flashcard.service')>()),
  flashcardService: service,
}));
vi.mock('@/services/pdf.service', () => ({ pdfService: { generateFlashcardsPDF: vi.fn() } }));
vi.mock('@/services/file.service', () => ({ fileService: { getFiles: vi.fn().mockResolvedValue([]) } }));
vi.mock('@/utils/limits', () => ({ checkAndGate: vi.fn().mockResolvedValue(true), invalidateCache: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { FlashcardsPage } from '../FlashcardsPage';

const LONG_NAME = 'Organic chemistry reaction mechanisms and stereochemistry '.repeat(3).trim().slice(0, 120);
const TWELVE_TAGS = Array.from({ length: 12 }, (_, index) => `tag-number-${index + 1}`);
const PAST = new Date(Date.now() - 86_400_000).toISOString();
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

function Where() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/flashcards']}>
      <Routes>
        <Route path="/flashcards" element={<FlashcardsPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const cardFor = async (deckId: string) => {
  await screen.findByTestId('deck-list');
  const card = screen.getAllByTestId('deck-card').find((element) => element.getAttribute('data-deck-id') === deckId);
  if (!card) throw new Error(`no card for deck ${deckId}`);
  return card;
};

beforeEach(() => {
  fake.current.reset();
  service.importDeck.mockReset();
});

describe('FlashcardsPage', () => {
  it('shows an empty state, not a list, when there are no decks', async () => {
    renderPage();
    expect(await screen.findByTestId('decks-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('deck-list')).not.toBeInTheDocument();
  });

  it('shows each deck with its category, tags, card and due counts', async () => {
    const due = fake.current.seedDeck({
      name: 'Biology',
      category: 'science',
      tags: ['cells', 'exam'],
      cards: [
        { question: 'q1', answer: 'a1' },
        { question: 'q2', answer: 'a2', nextDue: PAST },
        { question: 'q3', answer: 'a3', nextDue: FUTURE },
      ],
    });
    const done = fake.current.seedDeck({ name: 'History', cards: [{ question: 'q', answer: 'a', nextDue: FUTURE }] });
    renderPage();

    const first = within(await cardFor(due));
    expect(first.getByTestId('deck-name')).toHaveTextContent('Biology');
    expect(first.getByTestId('deck-category')).toHaveTextContent('Science');
    expect(first.getByTestId('deck-tags')).toHaveTextContent('cells');
    expect(first.getByTestId('deck-card-count')).toHaveTextContent('3');
    expect(first.getByTestId('deck-due')).toHaveTextContent('2 due');
    expect(first.queryByTestId('deck-pending')).not.toBeInTheDocument();

    const second = within(await cardFor(done));
    expect(second.getByTestId('deck-due')).toHaveTextContent('All caught up');
  });

  it('keeps Start and Edit whole, each on a row of its own, for a 120-character name and 12 tags', async () => {
    const id = fake.current.seedDeck({ name: LONG_NAME, tags: TWELVE_TAGS, cards: [{ question: 'q', answer: 'a' }] });
    renderPage();
    const card = await cardFor(id);
    const scope = within(card);

    const start = scope.getByTestId('card-start');
    const edit = scope.getByTestId('card-edit');
    for (const button of [start, edit]) {
      expect(button).toBeVisible();
      expect(button.className).toMatch(/\bw-full\b/);
      // never shortened with an ellipsis
      expect(button.className).not.toMatch(/truncate|line-clamp/);
    }
    expect(start).toHaveTextContent(/start/i);
    expect(edit).toHaveTextContent(/edit/i);
    // stacked: the two share a column container, not a row
    expect(start.parentElement).toBe(edit.parentElement);
    expect(start.parentElement?.className).toMatch(/flex-col|grid-cols-1|space-y/);

    // the whole name is reachable even where it is clamped
    expect(scope.getByTestId('deck-name')).toHaveAttribute('title', LONG_NAME);
    // every tag is in the accessible name of the list, however many are collapsed
    for (const tag of TWELVE_TAGS) expect(scope.getByTestId('deck-tags').getAttribute('aria-label')).toContain(tag);
    // the menu is a real, always-rendered button
    expect(scope.getByTestId('deck-menu')).toBeVisible();
  });

  it('starts studying at once from Start, and opens the editor from Edit', async () => {
    const user = userEvent.setup();
    const id = fake.current.seedDeck({ name: 'Biology', cards: [{ question: 'q', answer: 'a' }] });
    const view = renderPage();
    await user.click(within(await cardFor(id)).getByTestId('card-start'));
    expect(screen.getByTestId('location')).toHaveTextContent(`/flashcards/${id}/study`);
    view.unmount();

    renderPage();
    await user.click(within(await cardFor(id)).getByTestId('card-edit'));
    expect(screen.getByTestId('location')).toHaveTextContent(`/flashcards/${id}/edit`);
  });

  it('says "Saved on this device" for a deck with changes still to send', async () => {
    const id = fake.current.seedDeck({ name: 'Offline deck', pending: true });
    renderPage();
    expect(within(await cardFor(id)).getByTestId('deck-pending')).toHaveTextContent('Saved on this device');
  });

  it('puts the conflict banner for the section at the top and marks decks that have copies to review', async () => {
    const id = fake.current.seedDeck({ name: 'Conflicted' });
    const other = fake.current.seedDeck({ name: 'Fine' });
    renderPage();
    await cardFor(id);
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-scope', '"flashcards"');
    expect(within(await cardFor(id)).queryByTestId('deck-to-review')).not.toBeInTheDocument();

    const conflict: SyncConflict = {
      id: 'c1',
      entity: 'deck',
      entityId: id,
      deckId: null,
      section: 'flashcards',
      reason: 'edit_edit',
      fields: ['name'],
      copies: [],
      createdAt: new Date().toISOString(),
    } as SyncConflict;
    act(() => fake.current.setConflicts([conflict]));
    expect(within(await cardFor(id)).getByTestId('deck-to-review')).toBeInTheDocument();
    expect(within(await cardFor(other)).queryByTestId('deck-to-review')).not.toBeInTheDocument();
  });

  it('filters by search, category and tag, and keeps the filters and the view for the next visit', async () => {
    const user = userEvent.setup();
    const bio = fake.current.seedDeck({ name: 'Biology', category: 'science', tags: ['exam'] });
    const chem = fake.current.seedDeck({ name: 'Chemistry', category: 'science', tags: ['lab'] });
    const hist = fake.current.seedDeck({ name: 'History', category: 'history', tags: ['exam'] });
    const shown = () => screen.queryAllByTestId('deck-card').map((element) => element.getAttribute('data-deck-id'));

    const view = renderPage();
    await cardFor(bio);
    expect(shown()).toEqual(expect.arrayContaining([bio, chem, hist]));

    await user.selectOptions(screen.getByTestId('deck-filter-category'), 'science');
    expect(shown().sort()).toEqual([bio, chem].sort());
    await user.selectOptions(screen.getByTestId('deck-filter-tag'), 'exam');
    expect(shown()).toEqual([bio]);
    await user.selectOptions(screen.getByTestId('deck-filter-category'), '');
    await user.selectOptions(screen.getByTestId('deck-filter-tag'), '');
    await user.type(screen.getByTestId('deck-search'), 'chem');
    expect(shown()).toEqual([chem]);
    await user.click(screen.getByTestId('view-list'));
    expect(screen.getByTestId('deck-card')).toHaveAttribute('data-view', 'list');
    expect(fake.current.drafts.get('filters:flashcards')).toMatchObject({ search: 'chem', view: 'list', category: '', tag: '' });

    view.unmount();
    renderPage();
    await waitFor(() => expect(screen.getByTestId('deck-search')).toHaveValue('chem'));
    expect(shown()).toEqual([chem]);
    expect(screen.getByTestId('deck-card')).toHaveAttribute('data-view', 'list');
  });

  it('renames a deck from its menu through sync', async () => {
    const user = userEvent.setup();
    const id = fake.current.seedDeck({ name: 'Biology' });
    renderPage();
    const card = within(await cardFor(id));
    await user.click(card.getByTestId('deck-menu'));
    await user.click(screen.getByTestId('deck-menu-rename'));
    const input = within(screen.getByTestId('rename-dialog')).getByTestId('rename-input');
    await user.clear(input);
    await user.type(input, 'Cell biology');
    await user.click(screen.getByTestId('rename-submit'));
    await waitFor(() => expect(fake.current.deck(id)?.name).toBe('Cell biology'));
    expect(fake.current.callsTo('decks.update')).toEqual([{ name: 'decks.update', args: [id, { name: 'Cell biology' }] }]);
    await waitFor(() => expect(screen.queryByTestId('rename-dialog')).not.toBeInTheDocument());
  });

  it('deletes a deck only after confirming, and forgets its drafts and resume item', async () => {
    const user = userEvent.setup();
    const id = fake.current.seedDeck({ name: 'Biology', cards: [{ question: 'q', answer: 'a' }] });
    fake.current.drafts.set(`flashcard-study:${id}`, { v: 1 });
    fake.current.drafts.set(`flashcard-review:${id}`, { v: 1 });
    fake.current.drafts.set(`deck-edit:${id}`, { v: 1 });
    fake.current.module.setResumeItem({ kind: 'flashcards', id, title: 'Biology', detail: '', href: '', updatedAt: 1 });
    renderPage();
    const card = within(await cardFor(id));
    await user.click(card.getByTestId('deck-menu'));
    await user.click(screen.getByTestId('deck-menu-delete'));
    expect(fake.current.callsTo('decks.remove')).toHaveLength(0);
    await user.click(within(screen.getByTestId('delete-dialog')).getByTestId('delete-confirm'));
    await waitFor(() => expect(fake.current.deck(id)).toBeNull());
    expect(fake.current.callsTo('decks.remove')).toHaveLength(1);
    await waitFor(() => expect([...fake.current.drafts.keys()].filter((key) => key.endsWith(id))).toEqual([]));
    expect(fake.current.resumeItems()).toEqual([]);
    expect(await screen.findByTestId('decks-empty')).toBeInTheDocument();
  });

  it('opens sharing for the chosen deck', async () => {
    const user = userEvent.setup();
    const id = fake.current.seedDeck({ name: 'Biology' });
    renderPage();
    const card = within(await cardFor(id));
    await user.click(card.getByTestId('deck-menu'));
    await user.click(screen.getByTestId('deck-menu-share'));
    expect(screen.getByTestId('share-modal')).toHaveAttribute('data-content-id', id);
  });

  it("draws a deck's menu over the page, not inside the card that would clip it, and closes it on Escape or a press elsewhere", async () => {
    const user = userEvent.setup();
    const id = fake.current.seedDeck({ name: 'Biology' });
    renderPage();
    const card = await cardFor(id);
    const button = within(card).getByTestId('deck-menu');

    await user.click(button);
    const menu = screen.getByRole('menu', { name: 'Actions for Biology' });
    expect(card).not.toContainElement(menu);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(button).toHaveAttribute('aria-expanded', 'false');

    await user.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(screen.getByTestId('deck-search'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // The button itself still toggles it.
    await user.click(button);
    await user.click(button);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // While the page scrolls the menu stays open and goes with its button;
    // once the button is off the screen, the menu goes away.
    const holder = button.parentElement as HTMLElement;
    const at = (top: number) => ({ top, left: 300, right: 344, bottom: top + 44, width: 44, height: 44, x: 300, y: top, toJSON: () => ({}) }) as DOMRect;
    const place = vi.spyOn(holder, 'getBoundingClientRect').mockReturnValue(at(500));
    await user.click(button);
    expect(screen.getByRole('menu')).toHaveStyle({ top: '548px' });
    fireEvent.scroll(window);
    fireEvent(window, new Event('resize'));
    expect(screen.getByRole('menu')).toHaveStyle({ top: '548px' });
    place.mockReturnValue(at(380));
    fireEvent.scroll(window);
    expect(screen.getByRole('menu')).toHaveStyle({ top: '428px' });
    place.mockReturnValue(at(-200));
    fireEvent.scroll(window);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('offers writing by hand offline, and explains why generating and importing are not available', async () => {
    const user = userEvent.setup();
    fake.current.setOnline(false);
    renderPage();
    await user.click(await screen.findByTestId('deck-create'));
    const options = within(screen.getByTestId('create-options'));
    expect(options.getByTestId('offline-notice')).toBeInTheDocument();
    expect(options.getByTestId('create-from-files')).toBeDisabled();
    expect(options.getByTestId('create-from-topic')).toBeDisabled();
    expect(options.getByTestId('create-import')).toBeDisabled();
    expect(options.getByTestId('create-manual')).toBeEnabled();
    await user.click(options.getByTestId('create-manual'));
    expect(screen.getByTestId('location')).toHaveTextContent('/flashcards/create/manual');
  });

  it('imports a shared deck from a pasted link and asks sync to fetch it', async () => {
    const user = userEvent.setup();
    service.importDeck.mockResolvedValue(undefined);
    renderPage();
    await user.click(await screen.findByTestId('deck-import'));
    await user.type(screen.getByTestId('import-id-input'), 'https://app.example.com/share/flashcards/abc123');
    await user.click(screen.getByTestId('import-submit'));
    await waitFor(() => expect(service.importDeck).toHaveBeenCalledWith('abc123'));
    await waitFor(() => expect(fake.current.callsTo('requestSync')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('import-dialog')).not.toBeInTheDocument());
  });
});
