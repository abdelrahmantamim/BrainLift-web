import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import toast from 'react-hot-toast';
import { QuizzesPage } from './QuizzesPage';
import { calls, fake } from '@/components/quiz/__tests__/fakeSync';
import { quizService } from '@/services/quiz.service';
import { fileService } from '@/services/file.service';

vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@/services/quiz.service', () => ({ quizService: { generateQuiz: vi.fn(), importQuiz: vi.fn() } }));
vi.mock('@/services/file.service', () => ({ fileService: { getFiles: vi.fn() } }));
vi.mock('@/utils/limits', () => ({ checkAndGate: vi.fn().mockResolvedValue(true), invalidateCache: vi.fn() }));

const Where: React.FC = () => {
  const location = useLocation();
  return <div data-testid="where" data-path={location.pathname} data-state={JSON.stringify(location.state)} />;
};

function renderPage(entry: string | { pathname: string; state?: unknown } = '/quizzes') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/quizzes"
          element={
            <>
              <QuizzesPage />
              <Where />
            </>
          }
        />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const cards = () => screen.queryAllByTestId('quiz-card');
const cardIds = () => cards().map((card) => card.getAttribute('data-quiz-id'));
const card = (id: string) => cards().find((element) => element.getAttribute('data-quiz-id') === id)!;
const path = () => screen.getByTestId('where').getAttribute('data-path');
const FILTERS = 'filters:quizzes';

async function openMenuItem(user: ReturnType<typeof userEvent.setup>, id: string, name: string) {
  await user.click(within(card(id)).getByTestId('card-menu'));
  await user.click(screen.getByRole('menuitem', { name }));
}

describe('QuizzesPage', () => {
  beforeEach(() => {
    fake.reset();
    vi.clearAllMocks();
    vi.mocked(fileService.getFiles).mockResolvedValue([{ id: 'file-7', fileName: 'chapter-7.pdf' }] as never);
    const modalRoot = document.getElementById('modal-root') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'modal-root' }));
    modalRoot.innerHTML = '';
    fake.seed({ id: 'a', title: 'Algebra basics', category: 'math', difficulty: 'easy', tags: ['equations'], createdAt: '2026-01-03T00:00:00.000Z', stats: { attempts: 2, bestScore: 90, lastAttempt: '2026-01-04T00:00:00.000Z' } });
    fake.seed({ id: 'b', title: 'Cell biology', category: 'science', difficulty: 'hard', tags: ['cells'], createdAt: '2026-01-02T00:00:00.000Z' });
    fake.seed({ id: 'c', title: 'Star charts', category: 'astronomy', difficulty: null, createdAt: '2026-01-01T00:00:00.000Z' });
  });

  it('shows a placeholder while local data loads, then the quizzes — never a false "no quizzes"', () => {
    fake.setLoaded(false);
    renderPage();
    expect(screen.getByTestId('quizzes-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('quizzes-empty')).not.toBeInTheDocument();
    act(() => fake.setLoaded(true));
    expect(cardIds()).toEqual(['a', 'b', 'c']);
  });

  it('lists quizzes from the local store, newest first, with score and category', () => {
    renderPage();
    expect(cardIds()).toEqual(['a', 'b', 'c']);
    expect(within(card('a')).getByTestId('card-best-score')).toHaveTextContent('90%');
    expect(within(card('c')).getByTestId('card-category')).toHaveTextContent('Astronomy');
    expect(screen.getByTestId('quiz-list')).toHaveAttribute('data-view', 'grid');
  });

  it('shows an empty state with a way to create the first quiz', async () => {
    fake.reset();
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('quizzes-empty')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('quizzes-empty')).getByRole('button'));
    expect(screen.getByTestId('quiz-create-options')).toBeInTheDocument();
  });

  it('updates when the store changes underneath (sync, another tab)', () => {
    renderPage();
    act(() => {
      fake.seed({ id: 'd', title: 'From the phone', createdAt: '2026-02-01T00:00:00.000Z' });
    });
    expect(cardIds()).toEqual(['d', 'a', 'b', 'c']);
    act(() => fake.remoteRemove('b'));
    expect(cardIds()).toEqual(['d', 'a', 'c']);
  });

  it('searches titles, tags and categories', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(screen.getByTestId('quiz-search'), 'cell');
    expect(cardIds()).toEqual(['b']);
    await user.clear(screen.getByTestId('quiz-search'));
    await user.type(screen.getByTestId('quiz-search'), 'EQUATIONS');
    expect(cardIds()).toEqual(['a']);
    await user.clear(screen.getByTestId('quiz-search'));
    await user.type(screen.getByTestId('quiz-search'), 'zzz');
    expect(cards()).toHaveLength(0);
    expect(screen.getByText(/No quizzes match/i)).toBeInTheDocument();
  });

  it('filters by category (including an unknown one) and difficulty with dropdowns', async () => {
    const user = userEvent.setup();
    renderPage();
    const category = screen.getByTestId('quiz-filter-category');
    expect(category.tagName).toBe('SELECT');
    expect(within(category).getAllByRole('option').map((option) => option.textContent)).toEqual(['All categories', 'Astronomy', 'Math', 'Science']);
    await user.selectOptions(category, 'astronomy');
    expect(cardIds()).toEqual(['c']);
    await user.selectOptions(category, '');
    await user.selectOptions(screen.getByTestId('quiz-filter-difficulty'), 'hard');
    expect(cardIds()).toEqual(['b']);
  });

  it('remembers search, filters and view mode across visits', async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await user.type(screen.getByTestId('quiz-search'), 'a');
    await user.selectOptions(screen.getByTestId('quiz-filter-difficulty'), 'easy');
    await user.click(screen.getByTestId('quiz-view-list'));
    expect(fake.draft(FILTERS)).toEqual({ search: 'a', viewMode: 'list', category: '', difficulty: 'easy' });
    first.unmount();

    renderPage();
    expect(screen.getByTestId('quiz-search')).toHaveValue('a');
    expect(screen.getByTestId('quiz-filter-difficulty')).toHaveValue('easy');
    expect(screen.getByTestId('quiz-view-list')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('quiz-list')).toHaveAttribute('data-view', 'list');
    expect(cardIds()).toEqual(['a']);
    expect(card('a')).toHaveAttribute('data-view', 'list');
  });

  it('does not let the filters be changed before the stored ones have been read', () => {
    fake.setDraft(FILTERS, { search: 'cell', viewMode: 'list', category: '', difficulty: '' });
    fake.setDraftsReady(false);
    renderPage();
    expect(screen.getByTestId('quiz-search')).toBeDisabled();
    expect(screen.getByTestId('quiz-view-grid')).toBeDisabled();
    act(() => fake.setDraftsReady(true));
    expect(screen.getByTestId('quiz-search')).toHaveValue('cell');
    expect(cardIds()).toEqual(['b']);
    expect(fake.draft(FILTERS)).toMatchObject({ search: 'cell', viewMode: 'list' });
  });

  it('Start opens the quiz; Edit opens the editor', async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await user.click(within(card('a')).getByTestId('card-start'));
    expect(path()).toBe('/quiz/a/take');
    first.unmount();
    renderPage();
    await user.click(within(card('b')).getByTestId('card-edit'));
    expect(path()).toBe('/quiz/b/edit');
  });

  it('refuses to start a quiz with an incomplete question, with a clear message', async () => {
    fake.remoteChange('a', (quiz) => ({ ...quiz, questions: [...quiz.questions, { id: 'draft', question: '', options: ['', ''], correctAnswer: 0 }] }));
    const user = userEvent.setup();
    renderPage();
    await user.click(within(card('a')).getByTestId('card-start'));
    expect(path()).toBe('/quizzes');
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Question 4 is incomplete/), expect.anything());
  });

  it('opens generation from the file the Files page sent, once', async () => {
    renderPage({ pathname: '/quizzes', state: { fileId: 'file-7' } });
    const modal = await screen.findByTestId('quiz-generate-modal');
    expect(within(modal).getByTestId('generate-mode-files')).toHaveAttribute('aria-checked', 'true');
    expect(await within(modal).findByLabelText(/chapter-7\.pdf/)).toBeChecked();
    // The state is consumed, so Back or a reload does not reopen the dialog.
    expect(screen.getByTestId('where')).toHaveAttribute('data-state', 'null');
    expect(path()).toBe('/quizzes');
  });

  it('offers every way to create a quiz; the manual one works offline', async () => {
    fake.setOnline(false);
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('quiz-create-open'));
    for (const key of ['files', 'topic', 'notes', 'manual', 'import']) expect(screen.getByTestId(`quiz-create-${key}`)).toBeInTheDocument();
    expect(screen.getByTestId('quiz-create-manual')).toBeEnabled();
    await user.click(screen.getByTestId('quiz-create-manual'));
    expect(path()).toBe('/quiz/create/manual');
  });

  it('opens the generator in notes mode from the create options', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('quiz-create-open'));
    await user.click(screen.getByTestId('quiz-create-notes'));
    expect(await screen.findByTestId('generate-notes-input')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-create-options')).not.toBeInTheDocument();
  });

  it('renames through the local store, sending null for an emptied description', async () => {
    fake.remoteChange('a', (quiz) => ({ ...quiz, description: 'Old description' }));
    const user = userEvent.setup();
    renderPage();
    await openMenuItem(user, 'a', 'Rename');
    const dialog = screen.getByTestId('quiz-rename-dialog');
    const title = within(dialog).getByTestId('rename-title-input');
    expect(title).toHaveValue('Algebra basics');
    await user.clear(title);
    expect(within(dialog).getByTestId('rename-save')).toBeDisabled();
    await user.type(title, '  Algebra I  ');
    await user.clear(within(dialog).getByLabelText(/description/i));
    await user.click(within(dialog).getByTestId('rename-save'));
    await waitFor(() => expect(screen.queryByTestId('quiz-rename-dialog')).not.toBeInTheDocument());
    expect(calls.update).toEqual([{ id: 'a', patch: { title: 'Algebra I', description: null } }]);
    expect(within(card('a')).getByTestId('card-title')).toHaveTextContent('Algebra I');
    expect(within(card('a')).getByTestId('card-pending')).toBeInTheDocument();
  });

  it('edits tags, category and difficulty with dropdowns; "no difficulty" is sent as null', async () => {
    const user = userEvent.setup();
    renderPage();
    await openMenuItem(user, 'a', 'Edit Tags');
    const dialog = screen.getByTestId('quiz-tags-dialog');
    const category = within(dialog).getByTestId('tags-category-select');
    const difficulty = within(dialog).getByTestId('tags-difficulty-select');
    expect(category.tagName).toBe('SELECT');
    expect(category).toHaveValue('math');
    expect(difficulty).toHaveValue('easy');

    // A tag with a space and a comma can be typed; it is parsed on the comma / blur.
    const tags = within(dialog).getByTestId('tags-input');
    await user.type(tags, 'linear equations, graphs');
    fireEvent.blur(tags);
    await user.selectOptions(category, 'science');
    await user.selectOptions(difficulty, '');
    await user.click(within(dialog).getByTestId('tags-save'));
    await waitFor(() => expect(screen.queryByTestId('quiz-tags-dialog')).not.toBeInTheDocument());
    expect(calls.update).toEqual([{ id: 'a', patch: { tags: ['equations', 'linear equations', 'graphs'], category: 'science', difficulty: null } }]);
    expect(fake.quiz('a')).toMatchObject({ difficulty: null, category: 'science' });
  });

  it('keeps an unknown category selectable in the tags dialog and can clear it', async () => {
    const user = userEvent.setup();
    renderPage();
    await openMenuItem(user, 'c', 'Edit Tags');
    const dialog = screen.getByTestId('quiz-tags-dialog');
    const category = within(dialog).getByTestId('tags-category-select') as HTMLSelectElement;
    expect(category).toHaveValue('astronomy');
    expect(category.selectedOptions[0]).toHaveTextContent('Astronomy');
    await user.selectOptions(category, '');
    await user.click(within(dialog).getByTestId('tags-save'));
    await waitFor(() => expect(calls.update).toHaveLength(1));
    expect(calls.update[0].patch).toEqual({ tags: [], category: null, difficulty: null });
  });

  it('deletes after confirmation, along with the quiz’s attempt and editor drafts', async () => {
    fake.setDraft('quiz-take:b', { any: 'attempt' });
    fake.setDraft('quiz-edit:b', { any: 'editor' });
    const user = userEvent.setup();
    renderPage();
    await openMenuItem(user, 'b', 'Delete');
    const dialog = screen.getByTestId('quiz-delete-dialog');
    expect(dialog).toHaveTextContent('Cell biology');
    expect(calls.remove).toEqual([]);
    await user.click(within(dialog).getByTestId('quiz-delete-confirm'));
    await waitFor(() => expect(cardIds()).toEqual(['a', 'c']));
    expect(calls.remove).toEqual(['b']);
    expect(fake.draft('quiz-take:b')).toBeUndefined();
    expect(fake.draft('quiz-edit:b')).toBeUndefined();
  });

  it('keeps the dialog open and says so when a change cannot be stored', async () => {
    fake.failWrites(new Error('QuotaExceededError'));
    const user = userEvent.setup();
    renderPage();
    await openMenuItem(user, 'a', 'Rename');
    await user.type(screen.getByTestId('rename-title-input'), '!');
    await user.click(screen.getByTestId('rename-save'));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByTestId('quiz-rename-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('rename-title-input')).toHaveValue('Algebra basics!');
  });

  it('imports a shared quiz online and asks sync to fetch it', async () => {
    vi.mocked(quizService.importQuiz).mockResolvedValue(undefined as never);
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Import a quiz' }));
    const dialog = screen.getByTestId('quiz-import-dialog');
    await user.type(within(dialog).getByLabelText('Quiz ID'), ' shared-123 ');
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(screen.queryByTestId('quiz-import-dialog')).not.toBeInTheDocument());
    expect(quizService.importQuiz).toHaveBeenCalledWith('shared-123');
    expect(calls.requestSync).toBe(1);
    // Nothing was written locally: the server owns an imported quiz until sync brings it.
    expect(calls.create).toEqual([]);
  });

  it('explains that importing needs a connection when offline', async () => {
    fake.setOnline(false);
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Import a quiz' }));
    const dialog = screen.getByTestId('quiz-import-dialog');
    await user.type(within(dialog).getByLabelText('Quiz ID'), 'shared-123');
    expect(within(dialog).getByTestId('offline-notice')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled();
    expect(quizService.importQuiz).not.toHaveBeenCalled();
  });

  it('marks quizzes that have a conflict to review or changes not yet synced', () => {
    fake.remoteChange('a', (quiz) => ({ ...quiz, conflictId: 'conflict-1' }));
    fake.remoteChange('b', (quiz) => ({ ...quiz, pending: true }));
    renderPage();
    expect(within(card('a')).getByTestId('card-conflict')).toHaveTextContent('To review');
    expect(within(card('b')).getByTestId('card-pending')).toHaveTextContent('Saved on this device');
    expect(within(card('c')).queryByTestId('card-pending')).not.toBeInTheDocument();
  });

  it('shows many quizzes a page at a time', async () => {
    fake.reset();
    for (let i = 0; i < 30; i += 1) fake.seed({ id: `q${String(i).padStart(2, '0')}`, title: `Quiz ${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
    const user = userEvent.setup();
    renderPage();
    const shown = cards().length;
    expect(shown).toBeLessThan(30);
    await user.click(screen.getByRole('button', { name: /show more/i }));
    expect(cards().length).toBeGreaterThan(shown);
  });
});
