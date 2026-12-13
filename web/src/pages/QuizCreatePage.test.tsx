import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import toast from 'react-hot-toast';
import { QuizCreatePage } from './QuizCreatePage';
import { calls, fake } from '@/components/quiz/__tests__/fakeSync';
import type { EditorDoc } from '@/components/quiz/quizEditor';

vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const DRAFT = 'quiz-create';

function renderCreate(options: { strict?: boolean } = {}) {
  const tree = (
    <MemoryRouter initialEntries={['/quiz/create/manual']}>
      <Routes>
        <Route path="/quiz/create/manual" element={<QuizCreatePage />} />
        <Route path="/quizzes" element={<div data-testid="quizzes-route" />} />
      </Routes>
    </MemoryRouter>
  );
  return render(options.strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
}

const rows = () => screen.getAllByTestId('edit-row');
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

/** Fill in one question row completely. */
function fillQuestion(index: number, text: string, options: string[], correct: number) {
  const row = rows()[index];
  type(within(row).getByTestId('question-text-input'), text);
  options.forEach((option, optionIndex) => type(within(rows()[index]).getAllByTestId('option-input')[optionIndex], option));
  fireEvent.click(within(rows()[index]).getAllByTestId('option-correct')[correct]);
}

describe('QuizCreatePage', () => {
  beforeEach(() => {
    fake.reset();
    vi.clearAllMocks();
  });

  it('draws nothing until the stored draft has been read, then restores it', () => {
    const stored: EditorDoc = {
      title: 'Half-written quiz',
      description: 'Started yesterday',
      difficulty: 'hard',
      category: 'science',
      tags: ['cells'],
      questions: [{ id: 'row-1', question: 'What is a cell?', options: ['A unit of life', '', '', ''], correctAnswer: 0, explanation: '' }],
    };
    fake.setDraft(DRAFT, stored);
    fake.setDraftsReady(false);
    renderCreate();
    expect(screen.getByTestId('quiz-create-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('quiz-title-input')).not.toBeInTheDocument();
    act(() => fake.setDraftsReady(true));
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Half-written quiz');
    expect(screen.getByTestId('quiz-description-input')).toHaveValue('Started yesterday');
    expect(screen.getByTestId('quiz-difficulty-select')).toHaveValue('hard');
    expect(screen.getByTestId('quiz-category-select')).toHaveValue('science');
    expect(screen.getByText('cells')).toBeInTheDocument();
    expect(within(rows()[0]).getByTestId('question-text-input')).toHaveValue('What is a cell?');
    // Reading the draft did not overwrite it.
    expect(fake.draft(DRAFT)).toEqual(stored);
  });

  it('uses dropdowns for difficulty and category and wide inputs', () => {
    renderCreate();
    for (const id of ['quiz-difficulty-select', 'quiz-category-select']) {
      const select = screen.getByTestId(id);
      expect(select.tagName).toBe('SELECT');
      expect(select.closest('[data-dropdown]')).not.toBeNull();
    }
    expect(screen.getByTestId('quiz-title-input')).toHaveClass('w-full');
    expect(within(rows()[0]).getByTestId('question-text-input')).toHaveClass('w-full');
    expect(within(rows()[0]).getAllByTestId('option-input')).toHaveLength(4);
  });

  it('keeps every keystroke in the draft, so a reload brings the form back', () => {
    const first = renderCreate();
    type(screen.getByTestId('quiz-title-input'), 'Physics midterm');
    fillQuestion(0, 'What is the unit of force?', ['Newton', 'Joule'], 0);
    expect(fake.draft<EditorDoc>(DRAFT)).toMatchObject({ title: 'Physics midterm', questions: [{ question: 'What is the unit of force?', options: ['Newton', 'Joule', '', ''], correctAnswer: 0 }] });
    first.unmount();
    renderCreate();
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Physics midterm');
    expect(within(rows()[0]).getAllByTestId('option-input')[1]).toHaveValue('Joule');
    expect(calls.create).toEqual([]);
  });

  it('saves through the local store, clears the draft and returns to the list', async () => {
    const user = userEvent.setup();
    renderCreate();
    type(screen.getByTestId('quiz-title-input'), '  Physics midterm  ');
    type(screen.getByTestId('quiz-description-input'), 'Chapters 1–3');
    await user.selectOptions(screen.getByTestId('quiz-difficulty-select'), 'hard');
    await user.selectOptions(screen.getByTestId('quiz-category-select'), 'science');
    await user.type(screen.getByTestId('quiz-tags-input'), 'forces, motion{Enter}');
    fillQuestion(0, 'What is the unit of force?', ['Newton', 'Joule', 'Watt', 'Pascal'], 0);
    type(within(rows()[0]).getByTestId('question-explanation-input'), 'Named after Isaac Newton.');
    await user.click(screen.getByTestId('create-add-question'));
    fillQuestion(1, 'What is the unit of energy?', ['Newton', 'Joule', 'Watt', 'Pascal'], 1);
    // A row nobody typed in is simply left out.
    await user.click(screen.getByTestId('create-add-question'));

    await user.click(screen.getByTestId('create-quiz-save'));
    await waitFor(() => expect(screen.getByTestId('quizzes-route')).toBeInTheDocument());

    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toEqual({
      title: 'Physics midterm',
      description: 'Chapters 1–3',
      questions: [
        { id: expect.any(String), question: 'What is the unit of force?', options: ['Newton', 'Joule', 'Watt', 'Pascal'], correctAnswer: 0, explanation: 'Named after Isaac Newton.' },
        { id: expect.any(String), question: 'What is the unit of energy?', options: ['Newton', 'Joule', 'Watt', 'Pascal'], correctAnswer: 1 },
      ],
      tags: ['forces', 'motion'],
      category: 'science',
      difficulty: 'hard',
    });
    expect(fake.draft(DRAFT)).toBeUndefined();
    expect(toast.success).toHaveBeenCalledWith('Quiz saved');
  });

  it('works offline exactly the same', async () => {
    fake.setOnline(false);
    renderCreate();
    type(screen.getByTestId('quiz-title-input'), 'Offline quiz');
    fillQuestion(0, 'Does this work offline?', ['Yes', 'No'], 0);
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    await waitFor(() => expect(screen.getByTestId('quizzes-route')).toBeInTheDocument());
    expect(fake.allQuizzes()).toHaveLength(1);
    expect(fake.allQuizzes()[0]).toMatchObject({ title: 'Offline quiz', pending: true });
  });

  it('asks for a title, and for at least one question, without losing anything', () => {
    renderCreate();
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    expect(screen.getByRole('alert')).toHaveTextContent('Give the quiz a title.');
    expect(screen.getByTestId('quiz-title-input')).toHaveFocus();
    type(screen.getByTestId('quiz-title-input'), 'Only a title');
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    expect(screen.getByTestId('create-summary')).toHaveTextContent('Write at least one question before saving.');
    expect(calls.create).toEqual([]);
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Only a title');
  });

  it('saves an unfinished question as it is, flags it, and says it must be finished before starting', async () => {
    renderCreate();
    type(screen.getByTestId('quiz-title-input'), 'Work in progress');
    type(within(rows()[0]).getByTestId('question-text-input'), 'A question with no answers yet');
    expect(within(rows()[0]).getByTestId('question-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('create-summary')).toHaveTextContent('1 question · 1 not finished yet');
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    await waitFor(() => expect(screen.getByTestId('quizzes-route')).toBeInTheDocument());
    expect(calls.create[0].questions).toEqual([{ id: expect.any(String), question: 'A question with no answers yet', options: ['', '', '', ''], correctAnswer: 0 }]);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Finish the incomplete questions/));
  });

  it('does not flag a row nobody has typed in', () => {
    renderCreate();
    expect(within(rows()[0]).queryByTestId('question-invalid')).not.toBeInTheDocument();
  });

  it('adds, removes and reorders questions with always-visible controls; options stay within 2–6', async () => {
    const user = userEvent.setup();
    renderCreate();
    // One row: it cannot be removed.
    expect(within(rows()[0]).queryByTestId('row-remove')).toBeNull();
    type(within(rows()[0]).getByTestId('question-text-input'), 'First');
    await user.click(screen.getByTestId('create-add-question'));
    type(within(rows()[1]).getByTestId('question-text-input'), 'Second');
    for (const id of ['row-up', 'row-down', 'row-remove']) expect(within(rows()[1]).getByTestId(id)).toBeVisible();

    await user.click(within(rows()[1]).getByTestId('row-up'));
    expect(rows().map((row) => within(row).getByTestId('question-text-input')).map((input) => (input as HTMLTextAreaElement).value)).toEqual(['Second', 'First']);
    await user.click(within(rows()[0]).getByTestId('row-remove'));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]).getByTestId('question-text-input')).toHaveValue('First');

    await user.click(within(rows()[0]).getByTestId('option-add'));
    await user.click(within(rows()[0]).getByTestId('option-add'));
    expect(within(rows()[0]).getAllByTestId('option-input')).toHaveLength(6);
    expect(within(rows()[0]).queryByTestId('option-add')).toBeNull();
    for (let i = 0; i < 4; i += 1) await user.click(within(rows()[0]).getAllByTestId('option-remove')[0]);
    expect(within(rows()[0]).getAllByTestId('option-input')).toHaveLength(2);
    expect(within(rows()[0]).queryByTestId('option-remove')).toBeNull();
  });

  it('Discard empties the form and the draft', async () => {
    const user = userEvent.setup();
    renderCreate();
    expect(screen.queryByTestId('create-quiz-discard')).not.toBeInTheDocument();
    type(screen.getByTestId('quiz-title-input'), 'Never mind');
    await user.click(screen.getByTestId('create-quiz-discard'));
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('');
    expect(fake.draft(DRAFT)).toBeUndefined();
  });

  it('keeps the form and says so when the quiz cannot be stored', async () => {
    fake.failWrites(Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' }));
    renderCreate();
    type(screen.getByTestId('quiz-title-input'), 'Too big');
    fillQuestion(0, 'Q?', ['a', 'b'], 0);
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save — storage is full"));
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Too big');
    expect(fake.draft<EditorDoc>(DRAFT)?.title).toBe('Too big');
    expect(screen.getByTestId('create-quiz-save')).toBeEnabled();
  });

  it('creates one quiz however fast Save is pressed, also under StrictMode', async () => {
    const release = fake.holdWrites();
    renderCreate({ strict: true });
    type(screen.getByTestId('quiz-title-input'), 'Once');
    fillQuestion(0, 'Q?', ['a', 'b'], 1);
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    fireEvent.click(screen.getByTestId('create-quiz-save'));
    expect(screen.getByTestId('create-quiz-save')).toBeDisabled();
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId('quizzes-route')).toBeInTheDocument());
    expect(calls.create).toHaveLength(1);
    expect(fake.allQuizzes()).toHaveLength(1);
  });
});
