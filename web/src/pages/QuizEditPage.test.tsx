import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import toast from 'react-hot-toast';
import { QuizEditPage } from './QuizEditPage';
import { calls, fake } from '@/components/quiz/__tests__/fakeSync';
import type { EditorDraft } from '@/components/quiz/quizEditor';
import { toEditorDoc } from '@/components/quiz/quizEditor';

vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const QUIZ_ID = 'quiz-edit-1';
const DRAFT_KEY = `quiz-edit:${QUIZ_ID}`;

function renderEditor(options: { strict?: boolean } = {}) {
  const tree = (
    <MemoryRouter initialEntries={[`/quiz/${QUIZ_ID}/edit`]}>
      <Routes>
        <Route path="/quiz/:id/edit" element={<QuizEditPage />} />
        <Route path="/quizzes" element={<div data-testid="quizzes-route" />} />
        <Route path="/quiz/:id/take" element={<div data-testid="take-route" />} />
      </Routes>
    </MemoryRouter>
  );
  return render(options.strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
}

const rowIds = () => screen.queryAllByTestId('edit-row').map((row) => row.getAttribute('data-question-id'));
const storedIds = () => fake.quiz(QUIZ_ID)?.questions.map((question) => question.id);
const status = () => screen.getByTestId('edit-save-status').getAttribute('data-state');
const saved = () => waitFor(() => expect(status()).toBe('saved'));
const title = () => screen.getByTestId('quiz-title-input') as HTMLInputElement;

describe('QuizEditPage', () => {
  beforeEach(() => {
    fake.reset();
    vi.mocked(toast.error).mockClear();
    fake.seed({ id: QUIZ_ID, title: 'Arithmetic', description: 'Sums', difficulty: 'easy', category: 'math', tags: ['numbers'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows nothing — not even "not found" — until local data has loaded', () => {
    fake.setLoaded(false);
    renderEditor();
    expect(screen.getByTestId('quiz-edit-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-not-found')).not.toBeInTheDocument();
    act(() => fake.setLoaded(true));
    expect(screen.getByTestId('quiz-edit-page')).toBeInTheDocument();
  });

  it('waits for the draft before showing the editor, and says so when the quiz does not exist', () => {
    fake.setDraftsReady(false);
    renderEditor();
    expect(screen.getByTestId('quiz-edit-loading')).toBeInTheDocument();
    act(() => fake.remoteRemove(QUIZ_ID));
    expect(screen.queryByTestId('quiz-not-found')).not.toBeInTheDocument();
    act(() => fake.setDraftsReady(true));
    expect(screen.getByTestId('quiz-not-found')).toBeInTheDocument();
  });

  it('shows the quiz in the form, with dropdowns for difficulty and category', async () => {
    renderEditor();
    expect(title().value).toBe('Arithmetic');
    expect(screen.getByTestId('quiz-description-input')).toHaveValue('Sums');
    const difficulty = screen.getByTestId('quiz-difficulty-select');
    const category = screen.getByTestId('quiz-category-select');
    expect(difficulty.tagName).toBe('SELECT');
    expect(difficulty).toHaveValue('easy');
    expect(difficulty.closest('[data-dropdown]')).not.toBeNull();
    expect(category.tagName).toBe('SELECT');
    expect(category).toHaveValue('math');
    expect(screen.getAllByTestId('edit-row')).toHaveLength(3);
    expect(screen.getAllByTestId('question-text-input')[0]).toHaveValue('What is 1 + 1?');
    expect(screen.getByText('numbers')).toBeInTheDocument();
    await saved();
    // Opening the editor changes nothing.
    expect(calls.update).toEqual([]);
  });

  it('has the toolbar and row controls the brief names', () => {
    renderEditor();
    for (const id of ['edit-add', 'edit-shuffle', 'edit-undo', 'edit-redo', 'edit-save-status']) expect(screen.getByTestId(id)).toBeInTheDocument();
    const first = screen.getAllByTestId('edit-row')[0];
    for (const id of ['row-up', 'row-down', 'row-remove']) expect(within(first).getByTestId(id)).toBeVisible();
    expect(within(first).getByTestId('row-up')).toBeDisabled();
    expect(screen.getByTestId('edit-undo')).toBeDisabled();
    expect(screen.getByTestId('edit-redo')).toBeDisabled();
  });

  it('adds a question and saves the complete new array', async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.click(screen.getByTestId('edit-add'));
    expect(screen.getAllByTestId('edit-row')).toHaveLength(4);
    await saved();
    expect(calls.update).toHaveLength(1);
    expect(Object.keys(calls.update[0].patch)).toEqual(['questions']);
    expect(calls.update[0].patch.questions).toHaveLength(4);
    expect(storedIds()).toEqual(rowIds());
    // The unfinished question is stored as it is, and flagged.
    expect(fake.quiz(QUIZ_ID)?.questions[3]).toMatchObject({ question: '', options: ['', '', '', ''] });
    expect(within(screen.getAllByTestId('edit-row')[3]).getByTestId('question-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('edit-incomplete-note')).toBeInTheDocument();
  });

  it('groups a burst of typing into one undo step and one commit', async () => {
    renderEditor();
    fireEvent.change(title(), { target: { value: 'A' } });
    fireEvent.change(title(), { target: { value: 'Al' } });
    fireEvent.change(title(), { target: { value: 'Algebra' } });
    expect(title().value).toBe('Algebra');
    expect(status()).toBe('saving');
    expect(calls.update).toEqual([]);
    fireEvent.blur(title());
    await saved();
    expect(calls.update.map((call) => call.patch)).toEqual([{ title: 'Algebra' }]);

    fireEvent.click(screen.getByTestId('edit-undo'));
    expect(title().value).toBe('Arithmetic');
    await saved();
    expect(calls.update.map((call) => call.patch)).toEqual([{ title: 'Algebra' }, { title: 'Arithmetic' }]);
    expect(screen.getByTestId('edit-undo')).toBeDisabled();

    fireEvent.click(screen.getByTestId('edit-redo'));
    expect(title().value).toBe('Algebra');
    await saved();
    expect(fake.quiz(QUIZ_ID)?.title).toBe('Algebra');
  });

  it('ends a typing burst after a pause', async () => {
    vi.useFakeTimers();
    renderEditor();
    fireEvent.change(title(), { target: { value: 'Alg' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    fireEvent.change(title(), { target: { value: 'Algebra' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    // Still inside the burst: nothing committed yet.
    expect(calls.update).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(calls.update.map((call) => call.patch)).toEqual([{ title: 'Algebra' }]);
    expect(screen.getByTestId('edit-undo')).toBeEnabled();
  });

  it('typing in another field ends the first field’s burst', async () => {
    renderEditor();
    fireEvent.change(title(), { target: { value: 'Algebra' } });
    fireEvent.change(screen.getByTestId('quiz-description-input'), { target: { value: 'Equations' } });
    fireEvent.blur(screen.getByTestId('quiz-description-input'));
    await saved();
    expect(calls.update.map((call) => call.patch)).toEqual([{ title: 'Algebra' }, { description: 'Equations' }]);
    // Two steps, undone one at a time.
    fireEvent.click(screen.getByTestId('edit-undo'));
    expect(screen.getByTestId('quiz-description-input')).toHaveValue('Sums');
    expect(title().value).toBe('Algebra');
  });

  it('flushes unsaved keystrokes before Undo, so they are undone rather than lost', async () => {
    renderEditor();
    const input = screen.getAllByTestId('question-text-input')[0];
    fireEvent.change(input, { target: { value: 'What is one plus one?' } });
    // No blur, no pause: Undo arrives mid-burst.
    fireEvent.click(screen.getByTestId('edit-undo'));
    expect(screen.getAllByTestId('question-text-input')[0]).toHaveValue('What is 1 + 1?');
    expect(screen.getByTestId('edit-redo')).toBeEnabled();
    fireEvent.click(screen.getByTestId('edit-redo'));
    expect(screen.getAllByTestId('question-text-input')[0]).toHaveValue('What is one plus one?');
    await saved();
    expect(fake.quiz(QUIZ_ID)?.questions[0].question).toBe('What is one plus one?');
  });

  it('edits options, the correct answer and the explanation, and keeps 2–6 options', async () => {
    const user = userEvent.setup();
    renderEditor();
    const row = () => screen.getAllByTestId('edit-row')[1];
    fireEvent.change(within(row()).getAllByTestId('option-input')[0], { target: { value: 'three' } });
    fireEvent.blur(within(row()).getAllByTestId('option-input')[0]);
    await user.click(within(row()).getAllByTestId('option-correct')[2]);
    fireEvent.change(within(row()).getByTestId('question-explanation-input'), { target: { value: 'Because.' } });
    fireEvent.blur(within(row()).getByTestId('question-explanation-input'));
    await user.click(within(row()).getByTestId('option-add'));
    await user.click(within(row()).getByTestId('option-add'));
    expect(within(row()).getAllByTestId('option-input')).toHaveLength(6);
    expect(within(row()).queryByTestId('option-add')).not.toBeInTheDocument();
    await saved();
    expect(fake.quiz(QUIZ_ID)?.questions[1]).toMatchObject({
      options: ['three', '4', '5', '6', '', ''],
      correctAnswer: 2,
      explanation: 'Because.',
    });
    for (let i = 0; i < 4; i += 1) await user.click(within(row()).getAllByTestId('option-remove')[0]);
    expect(within(row()).getAllByTestId('option-input')).toHaveLength(2);
    expect(within(row()).queryByTestId('option-remove')).not.toBeInTheDocument();
    await saved();
    expect(fake.quiz(QUIZ_ID)?.questions[1].options).toEqual(['', '']);
  });

  it('removes a question, and Undo brings it back under its original id', async () => {
    const user = userEvent.setup();
    renderEditor();
    const before = rowIds();
    await user.click(within(screen.getAllByTestId('edit-row')[1]).getByTestId('row-remove'));
    expect(rowIds()).toEqual([before[0], before[2]]);
    await saved();
    expect(storedIds()).toEqual([before[0], before[2]]);
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(before);
    await saved();
    expect(storedIds()).toEqual(before);
    expect(fake.quiz(QUIZ_ID)?.questions[1]).toMatchObject({ id: before[1], question: 'What is 2 + 2?' });
  });

  it('reorders with the row arrows', async () => {
    const user = userEvent.setup();
    renderEditor();
    const [a, b, c] = rowIds();
    await user.click(within(screen.getAllByTestId('edit-row')[0]).getByTestId('row-down'));
    expect(rowIds()).toEqual([b, a, c]);
    await user.click(within(screen.getAllByTestId('edit-row')[2]).getByTestId('row-up'));
    expect(rowIds()).toEqual([b, c, a]);
    await saved();
    expect(storedIds()).toEqual([b, c, a]);
    expect(within(screen.getAllByTestId('edit-row')[2]).getByTestId('row-down')).toBeDisabled();
  });

  it('shuffles, keeping every question, and Undo restores the exact order', async () => {
    const user = userEvent.setup();
    renderEditor();
    const before = rowIds();
    await user.click(screen.getByTestId('edit-shuffle'));
    expect(rowIds()).not.toEqual(before);
    expect([...rowIds()].sort()).toEqual([...before].sort());
    await saved();
    expect(storedIds()).toEqual(rowIds());
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(before);
    await saved();
    expect(storedIds()).toEqual(before);
  });

  it('commits every state in order when clicks arrive faster than commits finish', async () => {
    const original = toEditorDoc(fake.quiz(QUIZ_ID)!);
    const release = fake.holdWrites();
    renderEditor();
    const shown: Array<Array<string | null>> = [];
    const click = (testId: string) => {
      fireEvent.click(screen.getByTestId(testId));
      shown.push(rowIds());
    };
    click('edit-add');
    click('edit-add');
    click('edit-shuffle');
    click('edit-undo');
    click('edit-undo');
    click('edit-redo');
    click('edit-shuffle');
    click('edit-undo');
    click('edit-add');
    expect(status()).toBe('saving');
    // At most one write is in flight however many states are waiting.
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.update.length).toBeLessThanOrEqual(1);

    await act(async () => release());
    await saved();
    // One commit per state shown, each the complete array of that state, in order.
    expect(calls.update.map((call) => call.patch.questions?.map((question) => question.id))).toEqual(shown);
    expect(storedIds()).toEqual(rowIds());

    // Undo everything: back to exactly the starting quiz.
    while (!(screen.getByTestId('edit-undo') as HTMLButtonElement).disabled) fireEvent.click(screen.getByTestId('edit-undo'));
    await saved();
    expect(toEditorDoc(fake.quiz(QUIZ_ID)!)).toEqual(original);
  });

  it('shows Saving… while a commit is in flight and Saved when it lands', async () => {
    const release = fake.holdWrites();
    renderEditor();
    expect(status()).toBe('saved');
    expect(screen.getByTestId('edit-save-status')).toHaveTextContent('Saved');
    fireEvent.click(screen.getByTestId('edit-add'));
    expect(status()).toBe('saving');
    expect(screen.getByTestId('edit-save-status')).toHaveTextContent('Saving…');
    await act(async () => release());
    await saved();
  });

  it('keeps retrying a failed commit and never drops it', async () => {
    vi.useFakeTimers();
    fake.failWrites(new Error('QuotaExceededError'));
    renderEditor();
    fireEvent.click(screen.getByTestId('edit-add'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(status()).toBe('error');
    expect(screen.getByTestId('edit-save-status')).toHaveTextContent(/Couldn.t save/);
    fake.failWrites(null);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(status()).toBe('saved');
    expect(storedIds()).toEqual(rowIds());
    expect(storedIds()).toHaveLength(4);
  });

  it('supports Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z', async () => {
    renderEditor();
    fireEvent.click(screen.getByTestId('edit-add'));
    expect(rowIds()).toHaveLength(4);
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(rowIds()).toHaveLength(3);
    fireEvent.keyDown(window, { key: 'Z', ctrlKey: true, shiftKey: true });
    expect(rowIds()).toHaveLength(4);
    fireEvent.keyDown(window, { key: 'z', metaKey: true });
    expect(rowIds()).toHaveLength(3);
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    expect(rowIds()).toHaveLength(4);
    await saved();
    expect(storedIds()).toHaveLength(4);
  });

  it('changes difficulty, category and tags as single steps; "No difficulty" is null', async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.selectOptions(screen.getByTestId('quiz-difficulty-select'), 'hard');
    await user.selectOptions(screen.getByTestId('quiz-category-select'), 'science');
    await user.selectOptions(screen.getByTestId('quiz-difficulty-select'), '');
    await user.type(screen.getByTestId('quiz-tags-input'), 'long division, primes{Enter}');
    await saved();
    expect(calls.update.map((call) => call.patch)).toEqual([
      { difficulty: 'hard' },
      { category: 'science' },
      { difficulty: null },
      { tags: ['numbers', 'long division'] },
      { tags: ['numbers', 'long division', 'primes'] },
    ]);
    expect(fake.quiz(QUIZ_ID)).toMatchObject({ difficulty: null, category: 'science', tags: ['numbers', 'long division', 'primes'] });
  });

  it('keeps an unknown category selectable under its own name', () => {
    fake.remoteChange(QUIZ_ID, (quiz) => ({ ...quiz, category: 'astronomy' }));
    renderEditor();
    const select = screen.getByTestId('quiz-category-select') as HTMLSelectElement;
    expect(select).toHaveValue('astronomy');
    expect(select.selectedOptions[0]).toHaveTextContent('Astronomy');
  });

  it('keeps its undo history in the draft, so reopening the editor can still undo', async () => {
    const user = userEvent.setup();
    const before = storedIds();
    const first = renderEditor();
    await user.click(screen.getByTestId('edit-add'));
    await user.click(within(screen.getAllByTestId('edit-row')[0]).getByTestId('row-remove'));
    await saved();
    const draft = fake.draft<EditorDraft>(DRAFT_KEY);
    expect(draft?.history.past).toHaveLength(2);
    first.unmount();

    renderEditor();
    expect(screen.getByTestId('edit-undo')).toBeEnabled();
    expect(rowIds()).toEqual(storedIds());
    await user.click(screen.getByTestId('edit-undo'));
    await user.click(screen.getByTestId('edit-undo'));
    expect(rowIds()).toEqual(before);
    await saved();
    expect(storedIds()).toEqual(before);
    await user.click(screen.getByTestId('edit-redo'));
    expect(rowIds()).toHaveLength(4);
  });

  it('restores keystrokes that were still unsaved when the page died, as an undoable step', async () => {
    const stored = toEditorDoc(fake.quiz(QUIZ_ID)!);
    const crashed: EditorDraft = {
      v: 1,
      quizId: QUIZ_ID,
      history: { past: [], present: { doc: stored, epoch: 0 }, future: [] },
      rebases: [],
      committed: stored,
      pending: { target: { field: 'title' }, value: 'Arithmetic for begin' },
    };
    fake.setDraft(DRAFT_KEY, crashed);
    renderEditor();
    expect(title().value).toBe('Arithmetic for begin');
    await saved();
    expect(fake.quiz(QUIZ_ID)?.title).toBe('Arithmetic for begin');
    fireEvent.click(screen.getByTestId('edit-undo'));
    expect(title().value).toBe('Arithmetic');
  });

  it('writes pending keystrokes to the draft as they are typed', () => {
    renderEditor();
    fireEvent.change(title(), { target: { value: 'Half-typ' } });
    expect(fake.draft<EditorDraft>(DRAFT_KEY)?.pending).toEqual({ target: { field: 'title' }, value: 'Half-typ' });
  });

  it('commits unsaved keystrokes when the editor is left mid-burst', async () => {
    const view = renderEditor();
    fireEvent.change(title(), { target: { value: 'Left in a hurry' } });
    view.unmount();
    await waitFor(() => expect(fake.quiz(QUIZ_ID)?.title).toBe('Left in a hurry'));
  });

  it('merges a background change into fields the student has not touched, without disturbing what is being typed', async () => {
    renderEditor();
    await saved();
    // Mid-burst in the title…
    fireEvent.change(title(), { target: { value: 'Arithmetic II' } });
    // …while another device changes the description and adds a question.
    act(() =>
      fake.remoteChange(QUIZ_ID, (quiz) => ({
        ...quiz,
        description: 'Edited on the phone',
        questions: [...quiz.questions, { id: 'from-phone', question: 'What is 9 - 4?', options: ['5', '6'], correctAnswer: 0 }],
      })),
    );
    await waitFor(() => expect(screen.getByTestId('quiz-description-input')).toHaveValue('Edited on the phone'));
    expect(rowIds()).toContain('from-phone');
    expect(title().value).toBe('Arithmetic II');

    fireEvent.blur(title());
    await saved();
    // Only the title was sent; the other device's work is untouched.
    expect(calls.update.map((call) => call.patch)).toEqual([{ title: 'Arithmetic II' }]);
    expect(fake.quiz(QUIZ_ID)).toMatchObject({ title: 'Arithmetic II', description: 'Edited on the phone' });
    expect(storedIds()).toContain('from-phone');

    // Undoing the local step does not undo the other device's change.
    fireEvent.click(screen.getByTestId('edit-undo'));
    await saved();
    expect(fake.quiz(QUIZ_ID)).toMatchObject({ title: 'Arithmetic', description: 'Edited on the phone' });
    expect(storedIds()).toContain('from-phone');
  });

  it('keeps a local edit when the same field is changed elsewhere, and does not echo-loop', async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.click(within(screen.getAllByTestId('edit-row')[0]).getByTestId('row-remove'));
    await saved();
    const updates = calls.update.length;
    act(() => fake.remoteChange(QUIZ_ID, (quiz) => ({ ...quiz, title: 'Renamed on the phone' })));
    await waitFor(() => expect(title().value).toBe('Renamed on the phone'));
    await saved();
    // Taking in a remote change is not a local edit: nothing is sent back.
    expect(calls.update).toHaveLength(updates);
    await user.click(screen.getByTestId('edit-undo'));
    await saved();
    expect(fake.quiz(QUIZ_ID)?.title).toBe('Renamed on the phone');
    expect(storedIds()).toHaveLength(3);
  });

  it('refuses Start for a quiz with an incomplete question, with a clear message', async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.click(screen.getByTestId('edit-add'));
    await user.click(screen.getByTestId('edit-start'));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Question 4 is incomplete/), expect.anything());
    expect(screen.queryByTestId('take-route')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('edit-undo'));
    await user.click(screen.getByTestId('edit-start'));
    await waitFor(() => expect(screen.getByTestId('take-route')).toBeInTheDocument());
  });

  it('Done saves what is pending, drops the draft and returns to the list', async () => {
    const user = userEvent.setup();
    renderEditor();
    fireEvent.change(title(), { target: { value: 'Finished title' } });
    await user.click(screen.getByTestId('edit-done'));
    await waitFor(() => expect(screen.getByTestId('quizzes-route')).toBeInTheDocument());
    expect(fake.quiz(QUIZ_ID)?.title).toBe('Finished title');
    expect(fake.draft(DRAFT_KEY)).toBeUndefined();
  });

  it('works the same under StrictMode: one commit per change', async () => {
    const user = userEvent.setup();
    renderEditor({ strict: true });
    await user.click(screen.getByTestId('edit-add'));
    fireEvent.change(title(), { target: { value: 'Strict' } });
    fireEvent.blur(title());
    await saved();
    expect(calls.update.map((call) => Object.keys(call.patch))).toEqual([['questions'], ['title']]);
    expect(storedIds()).toEqual(rowIds());
  });
});
