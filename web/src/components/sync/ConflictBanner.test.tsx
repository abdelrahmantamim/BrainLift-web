import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConflictCopy, HistoryEntry, SyncConflict, SyncStatus } from '@/sync/contract';
import { ConflictBanner, type ConflictScope } from './ConflictBanner';
import { HistoryDialog } from './HistoryDialog';
import { OfflineNotice } from './OfflineNotice';

const mocks = vi.hoisted(() => ({
  conflicts: [] as unknown[],
  scopes: [] as unknown[],
  status: { state: 'saved', online: true, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null } as unknown,
  online: true,
  resolve: vi.fn(),
  history: vi.fn(),
  restore: vi.fn(),
  attentionItems: [] as unknown[],
  dismiss: vi.fn(),
}));

vi.mock('@/sync', () => ({
  sync: { conflicts: { resolve: mocks.resolve, history: mocks.history, restore: mocks.restore } },
  useConflicts: (scope: unknown) => {
    mocks.scopes.push(scope);
    return mocks.conflicts;
  },
  useSyncStatus: () => mocks.status,
  useOnline: () => mocks.online,
  useAttentionItems: () => mocks.attentionItems,
  dismissAttentionItem: mocks.dismiss,
}));

const NOW = Date.now();
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

function copy(id: string, label: string, data: Record<string, unknown>, extra: Partial<ConflictCopy> = {}): ConflictCopy {
  return { id, label, at: hoursAgo(2), deleted: false, data, ...extra };
}

function cardConflict(id = 'conflict-1'): SyncConflict {
  return {
    id,
    entity: 'card',
    entityId: `card-${id}`,
    deckId: 'deck-1',
    section: 'flashcards',
    reason: 'edit_edit',
    fields: ['answer'],
    createdAt: hoursAgo(2),
    copies: [
      copy('current', 'Current version', { deckId: 'deck-1', question: 'What is osmosis?', answer: 'Water moving across a membrane' }),
      copy('cand-a', 'Chrome on Windows', { deckId: 'deck-1', question: 'What is osmosis?', answer: 'Diffusion of water' }),
      copy('cand-b', 'Safari on iPhone', { deckId: 'deck-1', question: 'What is osmosis?', answer: 'Last known answer' }, { deleted: true }),
    ],
  };
}

function quizConflict(): SyncConflict {
  const q = (id: string, question: string) => ({ id, question, options: ['Yes', 'No'], correctAnswer: 0 });
  return {
    id: 'conflict-quiz',
    entity: 'quiz',
    entityId: 'quiz-1',
    deckId: null,
    section: 'quizzes',
    reason: 'edit_edit',
    fields: ['title', 'questions'],
    createdAt: hoursAgo(1),
    copies: [
      copy('current', 'Current version', { title: 'Cell biology', description: 'Chapter 3', questions: [q('1', 'Is water wet?'), q('2', 'Is DNA a protein?'), q('3', 'Old question')] }),
      copy('cand-q', 'Firefox on Linux', { title: 'Cell biology (v2)', description: 'Chapter 3', questions: [q('1', 'Is water wet?'), q('2', 'Is DNA a nucleic acid?'), q('4', 'Brand new question')] }),
    ],
  };
}

function setConflicts(conflicts: SyncConflict[]) {
  mocks.conflicts = conflicts;
}

function setStatus(extra: Partial<SyncStatus>) {
  mocks.status = { state: 'saved', online: true, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null, ...extra };
}

function renderBanner(scope: ConflictScope = 'flashcards') {
  return render(<ConflictBanner scope={scope} />);
}

async function openReview(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Review' }));
  return screen.getByTestId('conflict-dialog');
}

beforeEach(() => {
  mocks.conflicts = [];
  mocks.scopes = [];
  mocks.online = true;
  mocks.attentionItems = [];
  mocks.dismiss.mockReset().mockResolvedValue(undefined);
  setStatus({});
  mocks.resolve.mockReset().mockResolvedValue(undefined);
  mocks.history.mockReset().mockResolvedValue([]);
  mocks.restore.mockReset().mockResolvedValue(undefined);
});

describe('ConflictBanner', () => {
  it('renders nothing when there is nothing to review', () => {
    const { container } = renderBanner();
    expect(screen.queryByTestId('conflict-banner')).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  it('asks the data layer for exactly the scope it was given', () => {
    renderBanner({ deckId: 'deck-9' });
    expect(mocks.scopes).toContainEqual({ deckId: 'deck-9' });
    mocks.scopes = [];
    renderBanner('quizzes');
    expect(mocks.scopes).toContain('quizzes');
  });

  it('says "1 to review" with one calm sentence and a Review button', () => {
    setConflicts([cardConflict()]);
    renderBanner();
    const banner = screen.getByTestId('conflict-banner');
    expect(banner).toHaveAttribute('data-count', '1');
    expect(banner).toHaveTextContent('1 to review');
    expect(banner).toHaveTextContent('Two devices changed the same card. Nothing was lost — choose which to keep.');
    expect(within(banner).getByRole('button', { name: 'Review' })).toBeInTheDocument();
    // Not an alert: it must not interrupt.
    expect(banner).not.toHaveAttribute('role', 'alert');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says "N to review" for several', () => {
    setConflicts([cardConflict('a'), cardConflict('b'), cardConflict('c')]);
    renderBanner();
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-count', '3');
    expect(screen.getByTestId('conflict-count')).toHaveTextContent('3 to review');
  });

  it('follows the count as conflicts are resolved elsewhere', () => {
    setConflicts([cardConflict('a'), cardConflict('b')]);
    const { rerender } = renderBanner();
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-count', '2');
    setConflicts([]);
    rerender(<ConflictBanner scope="flashcards" />);
    expect(screen.queryByTestId('conflict-banner')).toBeNull();
  });

  describe('changes the server refused', () => {
    it('shows the count even with no conflicts, and no Review button', () => {
      setStatus({ needsAttention: 2 });
      renderBanner();
      const banner = screen.getByTestId('conflict-banner');
      expect(banner).toHaveAttribute('data-count', '0');
      expect(banner).toHaveAttribute('data-attention', '2');
      expect(screen.getByTestId('attention-notice')).toHaveTextContent("2 changes couldn't be saved");
      expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
      expect(screen.queryByTestId('conflict-count')).toBeNull();
    });

    it('uses the singular for one', () => {
      setStatus({ needsAttention: 1 });
      renderBanner();
      expect(screen.getByTestId('attention-notice')).toHaveTextContent("1 change couldn't be saved");
    });

    it('lists each refused change when opened and lets the student dismiss it', async () => {
      const user = userEvent.setup();
      setStatus({ needsAttention: 2 });
      mocks.attentionItems = [
        { id: 'a1', kind: 'patch', entity: 'card', entityId: 'card-1', message: 'This card no longer exists', at: Date.now() - 60_000 },
        { id: 'a2', kind: 'quiz_attempt', entity: null, entityId: null, message: 'The quiz was deleted', at: Date.now() - 120_000 },
      ];
      renderBanner();
      // Nothing is listed (or read) until the student asks.
      expect(screen.queryByTestId('attention-list')).toBeNull();

      await user.click(screen.getByTestId('attention-toggle'));
      const rows = screen.getAllByTestId('attention-item');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent('Edit (card): This card no longer exists');
      expect(rows[1]).toHaveTextContent('Quiz result: The quiz was deleted');

      await user.click(within(rows[1]).getByTestId('attention-dismiss'));
      expect(mocks.dismiss).toHaveBeenCalledTimes(1);
      expect(mocks.dismiss).toHaveBeenCalledWith('a2');
    });

    it('explains on request; the notice itself stays until every change is dismissed', async () => {
      const user = userEvent.setup();
      setStatus({ needsAttention: 1 });
      renderBanner();
      const toggle = screen.getByTestId('attention-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTestId('attention-details')).not.toBeVisible();

      await user.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('attention-details')).toBeVisible();
      expect(screen.getByTestId('attention-details')).toHaveTextContent('still kept on this device');

      await user.click(toggle);
      expect(screen.getByTestId('attention-details')).not.toBeVisible();
      // Collapsing the explanation never hides the fact itself.
      expect(screen.getByTestId('attention-notice')).toBeVisible();
    });

    it('sits next to the conflicts when there are both', () => {
      setConflicts([cardConflict()]);
      setStatus({ needsAttention: 4 });
      renderBanner();
      const banner = screen.getByTestId('conflict-banner');
      expect(banner).toHaveAttribute('data-count', '1');
      expect(banner).toHaveTextContent('1 to review');
      expect(banner).toHaveTextContent("4 changes couldn't be saved");
    });
  });
});

describe('comparison dialog', () => {
  it('opens from Review and shows every copy, labelled by device and time', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);

    expect(dialog).toHaveAttribute('role', 'dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName('Review changes');
    expect(within(dialog).getByText('Card: What is osmosis?')).toBeInTheDocument();

    const copies = within(dialog).getAllByTestId('conflict-copy');
    expect(copies.map((element) => element.getAttribute('data-copy-id'))).toEqual(['current', 'cand-a', 'cand-b']);
    expect(within(copies[0]).getByRole('heading')).toHaveTextContent('Current version · 2 hours ago');
    expect(within(copies[1]).getByRole('heading')).toHaveTextContent('Chrome on Windows · 2 hours ago');
    expect(within(copies[2]).getByRole('heading')).toHaveTextContent('Deleted on Safari on iPhone');
    expect(copies[2]).toHaveAttribute('data-deleted', 'true');
    expect(copies[2]).toHaveTextContent('This copy deletes the card');
  });

  it('shows the fields and marks the differing ones with text, not only colour', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);
    const [current, candidate] = within(dialog).getAllByTestId('conflict-copy');

    const fieldsOf = (element: HTMLElement) =>
      within(element)
        .getAllByTestId('conflict-field')
        .map((field) => [field.getAttribute('data-field'), field.getAttribute('data-differs'), within(field).queryByText('Different') !== null]);

    expect(fieldsOf(current)).toEqual([
      ['question', 'false', false],
      ['answer', 'true', true],
    ]);
    expect(fieldsOf(candidate)).toEqual([
      ['question', 'false', false],
      ['answer', 'true', true],
    ]);
    expect(candidate).toHaveTextContent('Diffusion of water');
    expect(current).toHaveTextContent('Water moving across a membrane');
  });

  it.each([
    ['current', 0],
    ['cand-a', 1],
    ['cand-b', 2],
  ])('"Keep this one" on %s resolves with that copy', async (copyId, index) => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);

    const buttons = within(dialog).getAllByTestId('conflict-keep');
    expect(buttons.map((button) => button.getAttribute('data-copy-id'))).toEqual(['current', 'cand-a', 'cand-b']);
    await user.click(buttons[index]);

    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    expect(mocks.resolve).toHaveBeenCalledWith('conflict-1', { keep: copyId });
  });

  it('"Keep all as separate copies" resolves with keep: all', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);
    await user.click(within(dialog).getByTestId('conflict-keep-all'));
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    expect(mocks.resolve).toHaveBeenCalledWith('conflict-1', { keep: 'all' });
    expect(await screen.findByTestId('conflict-resolved-note')).toHaveTextContent('Every copy was kept as its own item.');
  });

  it('names what each button keeps for screen readers', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);
    expect(within(dialog).getByRole('button', { name: 'Keep this one: Current version' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Keep this one: Chrome on Windows' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Keep it deleted: Deleted on Safari on iPhone' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Keep all as separate copies' })).toBeInTheDocument();
  });

  it('steps through several conflicts and advances after each resolution', async () => {
    const user = userEvent.setup();
    const conflicts = [cardConflict('first'), cardConflict('second'), quizConflict()];
    setConflicts(conflicts);
    // The store drops a conflict as soon as its resolution is queued.
    mocks.resolve.mockImplementation(async (id: string) => {
      setConflicts((mocks.conflicts as SyncConflict[]).filter((conflict) => conflict.id !== id));
    });
    const { rerender } = renderBanner();
    const dialog = await openReview(user);

    expect(within(dialog).getByTestId('conflict-position')).toHaveTextContent('1 of 3');
    expect(within(dialog).getByTestId('conflict-item')).toHaveAttribute('data-conflict-id', 'first');
    expect(within(dialog).getByTestId('conflict-prev')).toBeDisabled();

    await user.click(within(dialog).getByTestId('conflict-next'));
    expect(within(dialog).getByTestId('conflict-item')).toHaveAttribute('data-conflict-id', 'second');
    expect(within(dialog).getByTestId('conflict-position')).toHaveTextContent('2 of 3');

    await user.click(within(dialog).getAllByTestId('conflict-keep')[1]);
    expect(mocks.resolve).toHaveBeenLastCalledWith('second', { keep: 'cand-a' });
    rerender(<ConflictBanner scope="flashcards" />);

    // Still open, on the next item, with the line about history.
    expect(await within(dialog).findByTestId('conflict-resolved-note')).toHaveTextContent('The other copies are in history.');
    expect(within(dialog).getByTestId('conflict-item')).toHaveAttribute('data-conflict-id', 'conflict-quiz');
    expect(within(dialog).getByTestId('conflict-position')).toHaveTextContent('2 of 2');
    expect(screen.getByTestId('conflict-banner')).toHaveAttribute('data-count', '2');
  });

  it('moves on straight away even if the store has not caught up, and ends on a done state', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);

    await user.click(within(dialog).getAllByTestId('conflict-keep')[0]);

    expect(await within(dialog).findByTestId('conflict-done')).toHaveTextContent('Nothing left to review.');
    expect(within(dialog).queryByTestId('conflict-item')).toBeNull();
    expect(within(dialog).getByTestId('conflict-resolved-note')).toHaveTextContent('The other copies are in history.');
    expect(within(dialog).getByTestId('conflict-history-link')).toBeInTheDocument();
  });

  it('keeps the dialog (and the history line) when the last conflict leaves the banner', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    mocks.resolve.mockImplementation(async () => setConflicts([]));
    const { rerender } = renderBanner();
    const dialog = await openReview(user);
    await user.click(within(dialog).getAllByTestId('conflict-keep')[1]);
    rerender(<ConflictBanner scope="flashcards" />);

    expect(screen.queryByTestId('conflict-banner')).toBeNull();
    expect(await screen.findByTestId('conflict-resolved-note')).toBeInTheDocument();
    expect(screen.getByTestId('conflict-done')).toBeInTheDocument();
  });

  it('works offline: the choice is queued and the dialog says so', async () => {
    const user = userEvent.setup();
    mocks.online = false;
    setStatus({ state: 'offline', online: false });
    setConflicts([cardConflict()]);
    renderBanner();
    const dialog = await openReview(user);
    await user.click(within(dialog).getAllByTestId('conflict-keep')[1]);

    expect(mocks.resolve).toHaveBeenCalledWith('conflict-1', { keep: 'cand-a' });
    expect(await within(dialog).findByTestId('conflict-resolved-note')).toHaveTextContent('will be sent when you are back online');
  });

  it('says so and stays on the item when the choice cannot be stored', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    mocks.resolve.mockRejectedValueOnce(new Error('QuotaExceededError'));
    renderBanner();
    const dialog = await openReview(user);
    await user.click(within(dialog).getAllByTestId('conflict-keep')[0]);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('could not be saved');
    expect(within(dialog).getByTestId('conflict-item')).toHaveAttribute('data-conflict-id', 'conflict-1');
    expect(within(dialog).queryByTestId('conflict-resolved-note')).toBeNull();

    // The buttons work again for a second try.
    await user.click(within(dialog).getAllByTestId('conflict-keep')[0]);
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
    expect(await within(dialog).findByTestId('conflict-done')).toBeInTheDocument();
  });

  it('ignores a second click while the first choice is being stored', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    let finish: () => void = () => {};
    mocks.resolve.mockImplementation(() => new Promise<void>((done) => (finish = done)));
    renderBanner();
    const dialog = await openReview(user);
    const [first, second] = within(dialog).getAllByTestId('conflict-keep');
    await user.click(first);
    expect(second).toBeDisabled();
    expect(within(dialog).getByTestId('conflict-keep-all')).toBeDisabled();
    await user.click(second);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    finish();
    expect(await within(dialog).findByTestId('conflict-done')).toBeInTheDocument();
  });

  it('closes with Escape and returns focus to Review', async () => {
    const user = userEvent.setup();
    setConflicts([cardConflict()]);
    renderBanner();
    await openReview(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('conflict-dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Review' })).toHaveFocus();
  });

  it('diffs a quiz question by question', async () => {
    const user = userEvent.setup();
    setConflicts([quizConflict()]);
    renderBanner('quizzes');
    const dialog = await openReview(user);
    const [current, candidate] = within(dialog).getAllByTestId('conflict-copy');

    expect(within(dialog).getByText('Quiz: Cell biology')).toBeInTheDocument();
    expect(within(candidate).getAllByTestId('conflict-field').map((field) => [field.getAttribute('data-field'), field.getAttribute('data-differs')])).toEqual([
      ['title', 'true'],
      ['description', 'false'],
    ]);

    // Only the differences by default; the status is written out.
    const statuses = (element: HTMLElement) => within(element).getAllByTestId('conflict-question').map((row) => row.getAttribute('data-status'));
    expect(statuses(candidate)).toEqual(['changed', 'added', 'removed']);
    expect(within(candidate).getByText('Changed')).toBeInTheDocument();
    expect(within(candidate).getByText('Added')).toBeInTheDocument();
    expect(within(candidate).getByText('Removed')).toBeInTheDocument();
    expect(candidate).toHaveTextContent('3 questions · 3 different');
    expect(candidate).toHaveTextContent('Is DNA a nucleic acid?');
    expect(candidate).toHaveTextContent('Brand new question');
    expect(candidate).toHaveTextContent('Old question');

    expect(statuses(current)).toEqual(['differs', 'differs']);
    expect(within(current).getAllByText('Differs in another copy')).toHaveLength(2);

    await user.click(within(candidate).getByRole('button', { name: 'Show all questions' }));
    expect(statuses(candidate)).toEqual(['same', 'changed', 'added', 'removed']);
    // The correct answer is marked in words.
    expect(within(candidate).getAllByText('(correct answer)').length).toBeGreaterThan(0);

    await user.click(within(candidate).getByTestId('conflict-keep'));
    expect(mocks.resolve).toHaveBeenCalledWith('conflict-quiz', { keep: 'cand-q' });
  });
});

describe('history', () => {
  const entries: HistoryEntry[] = [
    { id: 'h1', entity: 'card', entityId: 'card-1', reason: 'conflict_unchosen', label: 'Chrome on Windows', at: hoursAgo(3), data: { deckId: 'deck-1', question: 'What is osmosis?', answer: 'Diffusion of water' } },
    { id: 'h2', entity: 'deck', entityId: 'deck-2', reason: 'deleted', label: 'This device', at: hoursAgo(30), data: { name: 'Old deck', category: 'Misc' } },
    { id: 'h3', entity: 'card', entityId: 'card-7', reason: 'conflict_replaced', label: 'Safari on iPhone', at: hoursAgo(5), data: { deckId: 'deck-2', question: 'Other deck card', answer: 'x' } },
  ];

  async function resolveAndOpenHistory(user: ReturnType<typeof userEvent.setup>, scope: ConflictScope = 'flashcards') {
    setConflicts([cardConflict()]);
    renderBanner(scope);
    const dialog = await openReview(user);
    await user.click(within(dialog).getAllByTestId('conflict-keep')[0]);
    await user.click(await within(dialog).findByTestId('conflict-history-link'));
    return screen.findByTestId('history-dialog');
  }

  it('opens from the line shown after resolving and lists earlier copies', async () => {
    const user = userEvent.setup();
    mocks.history.mockResolvedValue(entries);
    const history = await resolveAndOpenHistory(user);

    expect(history).toHaveAccessibleName('History');
    expect(mocks.history).toHaveBeenCalledWith({ section: 'flashcards' });
    const rows = await within(history).findAllByTestId('history-entry');
    expect(rows.map((row) => row.getAttribute('data-history-id'))).toEqual(['h1', 'h2', 'h3']);
    expect(rows[0]).toHaveTextContent('Card: What is osmosis?');
    expect(rows[0]).toHaveTextContent('Not chosen in a review · Chrome on Windows · 3 hours ago');
    expect(rows[0]).toHaveTextContent('Diffusion of water');
    expect(rows[1]).toHaveTextContent('Deck: Old deck');
    expect(rows[1]).toHaveTextContent('Deleted · This device · 1 day ago');
    // The review dialog is still there underneath.
    expect(screen.getByTestId('conflict-dialog')).toBeInTheDocument();
  });

  it('asks by section for the quizzes page', async () => {
    const user = userEvent.setup();
    setConflicts([quizConflict()]);
    renderBanner('quizzes');
    const dialog = await openReview(user);
    await user.click(within(dialog).getByTestId('conflict-keep-all'));
    await user.click(await within(dialog).findByTestId('conflict-history-link'));
    await screen.findByTestId('history-dialog');
    expect(mocks.history).toHaveBeenCalledWith({ section: 'quizzes' });
  });

  it('narrows a deck scope to that deck and its cards', async () => {
    const user = userEvent.setup();
    mocks.history.mockResolvedValue(entries);
    const history = await resolveAndOpenHistory(user, { deckId: 'deck-2' });
    expect(mocks.history).toHaveBeenCalledWith({ section: 'flashcards' });
    const rows = await within(history).findAllByTestId('history-entry');
    expect(rows.map((row) => row.getAttribute('data-history-id'))).toEqual(['h2', 'h3']);
  });

  it('"Restore as a copy" restores that entry and confirms it', async () => {
    const user = userEvent.setup();
    mocks.history.mockResolvedValue(entries);
    const history = await resolveAndOpenHistory(user);
    const buttons = await within(history).findAllByTestId('history-restore');
    expect(buttons[1]).toHaveAccessibleName('Restore as a copy: Deck: Old deck');

    await user.click(buttons[1]);
    expect(mocks.restore).toHaveBeenCalledTimes(1);
    expect(mocks.restore).toHaveBeenCalledWith('h2');
    await waitFor(() => expect(buttons[1]).toHaveTextContent('Restored as a copy'));
    expect(buttons[1]).toBeDisabled();
    expect(buttons[0]).toBeEnabled();
  });

  it('reports a failed restore and allows another try', async () => {
    const user = userEvent.setup();
    mocks.history.mockResolvedValue(entries);
    mocks.restore.mockRejectedValueOnce(new Error('network'));
    const history = await resolveAndOpenHistory(user);
    const [button] = await within(history).findAllByTestId('history-restore');

    await user.click(button);
    expect(await within(history).findByRole('alert')).toHaveTextContent('Could not restore this copy');
    expect(button).toBeEnabled();

    await user.click(button);
    await waitFor(() => expect(button).toHaveTextContent('Restored as a copy'));
    expect(mocks.restore).toHaveBeenCalledTimes(2);
  });

  it('offline: explains instead of failing, and does not call the server', async () => {
    const user = userEvent.setup();
    mocks.online = false;
    const history = await resolveAndOpenHistory(user);
    expect(within(history).getByTestId('offline-notice')).toHaveTextContent(
      'History needs a connection. You’re offline — everything else keeps working.',
    );
    expect(mocks.history).not.toHaveBeenCalled();
    expect(within(history).queryByTestId('history-error')).toBeNull();
  });

  it('loads by itself when the connection comes back', async () => {
    mocks.online = false;
    mocks.history.mockResolvedValue(entries);
    const { rerender } = render(<HistoryDialog open onClose={() => {}} scope="flashcards" />);
    expect(screen.getByTestId('offline-notice')).toBeInTheDocument();

    mocks.online = true;
    rerender(<HistoryDialog open onClose={() => {}} scope="flashcards" />);
    expect(await screen.findAllByTestId('history-entry')).toHaveLength(3);
    expect(screen.queryByTestId('offline-notice')).toBeNull();
  });

  it('shows an empty state', async () => {
    render(<HistoryDialog open onClose={() => {}} scope="quizzes" />);
    expect(await screen.findByTestId('history-empty')).toHaveTextContent('No earlier copies yet');
  });

  it('offers a retry when the list cannot be loaded', async () => {
    const user = userEvent.setup();
    mocks.history.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(entries);
    render(<HistoryDialog open onClose={() => {}} scope="flashcards" />);
    expect(await screen.findByTestId('history-error')).toHaveTextContent('History could not be loaded');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByTestId('history-entry')).toHaveLength(3);
  });

  it('can be asked for a single item', async () => {
    render(<HistoryDialog open onClose={() => {}} scope={{ entity: 'quiz', entityId: 'quiz-1' }} />);
    await screen.findByTestId('history-empty');
    expect(mocks.history).toHaveBeenCalledWith({ entity: 'quiz', entityId: 'quiz-1' });
    expect(mocks.history).toHaveBeenCalledTimes(1);
  });

  it('Escape closes history first and leaves the review open', async () => {
    const user = userEvent.setup();
    await resolveAndOpenHistory(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('history-dialog')).toBeNull();
    expect(screen.getByTestId('conflict-dialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('conflict-dialog')).toBeNull();
  });
});

describe('OfflineNotice', () => {
  it('names the feature and reassures', () => {
    render(<OfflineNotice feature="Generating flashcards" />);
    const notice = screen.getByTestId('offline-notice');
    expect(notice).toHaveTextContent('Generating flashcards needs a connection. You’re offline — everything else keeps working.');
    expect(notice).toHaveAttribute('role', 'note');
    expect(notice.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
