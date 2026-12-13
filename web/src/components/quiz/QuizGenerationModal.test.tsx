import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';
import { QuizGenerationModal } from './QuizGenerationModal';
import { calls, fake } from './__tests__/fakeSync';
import { quizService } from '@/services/quiz.service';
import { fileService } from '@/services/file.service';
import { checkAndGate } from '@/utils/limits';

vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@/services/quiz.service', () => ({ quizService: { generateQuiz: vi.fn() } }));
vi.mock('@/services/file.service', () => ({ fileService: { getFiles: vi.fn() } }));
vi.mock('@/utils/limits', () => ({ checkAndGate: vi.fn(), invalidateCache: vi.fn() }));

const generateQuiz = vi.mocked(quizService.generateQuiz);
const NOTES = 'Mitochondria are the powerhouse of the cell. Ribosomes build proteins.';

const generated = {
  title: 'Cell biology',
  description: 'From your notes',
  questions: [
    { question: 'What builds proteins?', options: ['Ribosomes', 'Mitochondria', 'Nucleus', 'Golgi'], correctAnswer: 0, explanation: 'Ribosomes do.' },
    { question: 'What is the powerhouse?', options: ['Ribosomes', 'Mitochondria', 'Nucleus', 'Golgi'], correctAnswer: 1 },
  ],
  tags: ['biology'],
  category: 'science',
  difficulty: 'medium',
};

const httpError = (status: number, error?: { code?: string; message?: string }) => Object.assign(new Error('Request failed'), { response: { status, data: { error } } });

function renderModal(props: Partial<React.ComponentProps<typeof QuizGenerationModal>> = {}) {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(<QuizGenerationModal isOpen onClose={onClose} onCreated={onCreated} {...props} />);
  return { onClose, onCreated };
}

const submit = () => fireEvent.click(screen.getByTestId('generate-submit'));

describe('QuizGenerationModal', () => {
  beforeEach(() => {
    fake.reset();
    vi.clearAllMocks();
    vi.mocked(checkAndGate).mockResolvedValue(true);
    vi.mocked(fileService.getFiles).mockResolvedValue([
      { id: 'file-1', fileName: 'biology.pdf' },
      { id: 'file-2', fileName: 'scan.pdf' },
    ] as never);
    generateQuiz.mockResolvedValue(generated as never);
  });

  it('offers topic, files and notes', () => {
    renderModal();
    for (const mode of ['topic', 'files', 'notes']) expect(screen.getByTestId(`generate-mode-${mode}`)).toBeInTheDocument();
    expect(screen.getByTestId('generate-mode-topic')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('generate-topic-input')).toBeInTheDocument();
    expect(screen.queryByTestId('generate-notes-input')).not.toBeInTheDocument();
  });

  it('sends pasted notes as { type: "notes", content } and saves the quiz exactly once', async () => {
    const user = userEvent.setup();
    const { onClose, onCreated } = renderModal();
    await user.click(screen.getByTestId('generate-mode-notes'));
    fireEvent.change(screen.getByTestId('generate-notes-input'), { target: { value: `  ${NOTES}  ` } });
    fireEvent.change(screen.getByTestId('generate-count-input'), { target: { value: '7' } });
    submit();
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    expect(generateQuiz).toHaveBeenCalledTimes(1);
    expect(generateQuiz).toHaveBeenCalledWith({ type: 'notes', content: NOTES, questionCount: 7, difficulty: 'medium', languagePreference: 'auto-detect-default-english' });
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toEqual({
      title: 'Cell biology',
      description: 'From your notes',
      questions: [
        { question: 'What builds proteins?', options: ['Ribosomes', 'Mitochondria', 'Nucleus', 'Golgi'], correctAnswer: 0, explanation: 'Ribosomes do.' },
        { question: 'What is the powerhouse?', options: ['Ribosomes', 'Mitochondria', 'Nucleus', 'Golgi'], correctAnswer: 1 },
      ],
      tags: ['biology'],
      category: 'science',
      difficulty: 'medium',
    });
    expect(fake.allQuizzes()).toHaveLength(1);
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cell biology' }));
    expect(toast.success).toHaveBeenCalledWith('Quiz generated!');
  });

  it('validates only the chosen mode', async () => {
    const user = userEvent.setup();
    renderModal();
    // Topic mode, nothing typed.
    submit();
    expect(await screen.findByText(/at least 3 characters/i)).toBeInTheDocument();
    expect(generateQuiz).not.toHaveBeenCalled();

    // Notes mode: the empty topic no longer matters, the notes do.
    await user.click(screen.getByTestId('generate-mode-notes'));
    submit();
    expect(await screen.findByText(/at least 10 characters/i)).toBeInTheDocument();
    expect(screen.queryByText(/at least 3 characters/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('generate-notes-input'), { target: { value: NOTES } });
    expect(screen.queryByText(/at least 10 characters/i)).not.toBeInTheDocument();
    submit();
    await waitFor(() => expect(generateQuiz).toHaveBeenCalledTimes(1));
    expect(generateQuiz.mock.calls[0][0]).not.toHaveProperty('topic');
  });

  it('requires a file in files mode and sends the chosen ones', async () => {
    const user = userEvent.setup();
    renderModal({ defaultMode: 'files' });
    await user.click(await screen.findByLabelText(/biology\.pdf/));
    await user.click(screen.getByLabelText(/biology\.pdf/));
    submit();
    expect(await screen.findByText(/choose at least one file/i)).toBeInTheDocument();
    expect(generateQuiz).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText(/biology\.pdf/));
    submit();
    await waitFor(() => expect(generateQuiz).toHaveBeenCalledTimes(1));
    expect(generateQuiz.mock.calls[0][0]).toMatchObject({ type: 'files', fileIds: ['file-1'] });
  });

  it('opens with the file from the Files page already ticked', async () => {
    renderModal({ preselectedFileId: 'file-2' });
    expect(screen.getByTestId('generate-mode-files')).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByLabelText(/scan\.pdf/)).toBeChecked();
    expect(screen.getByLabelText(/biology\.pdf/)).not.toBeChecked();
  });

  it('rejects a question count outside 5–10', async () => {
    renderModal();
    fireEvent.change(screen.getByTestId('generate-topic-input'), { target: { value: 'Cells' } });
    fireEvent.change(screen.getByTestId('generate-count-input'), { target: { value: '25' } });
    submit();
    expect(await screen.findByText(/between 5 and 10/i)).toBeInTheDocument();
    expect(generateQuiz).not.toHaveBeenCalled();
  });

  it('offline: explains why and disables the submit button', () => {
    fake.setOnline(false);
    renderModal({ defaultMode: 'notes' });
    expect(screen.getByTestId('offline-notice')).toHaveTextContent(/Generating a quiz needs a connection/);
    expect(screen.getByTestId('generate-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('generate-notes-input'), { target: { value: NOTES } });
    fireEvent.submit(screen.getByTestId('generate-submit').closest('form')!);
    expect(generateQuiz).not.toHaveBeenCalled();
    // Back online: usable again, with what was typed still there.
    act(() => fake.setOnline(true));
    expect(screen.queryByTestId('offline-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('generate-submit')).toBeEnabled();
    expect(screen.getByTestId('generate-notes-input')).toHaveValue(NOTES);
  });

  it('shows the server message when a file has no readable text (422)', async () => {
    generateQuiz.mockRejectedValue(httpError(422, { code: 'FILE_TEXT_UNAVAILABLE', message: 'No text could be read from "scan.pdf". Try a different file.' }));
    const { onClose } = renderModal({ preselectedFileId: 'file-2' });
    await screen.findByLabelText(/scan\.pdf/);
    submit();
    expect(await screen.findByTestId('generate-error')).toHaveTextContent('No text could be read from "scan.pdf". Try a different file.');
    expect(calls.create).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('generate-submit')).toBeEnabled();
  });

  it('asks to try again when the AI output was unusable (502), and a retry can succeed', async () => {
    generateQuiz.mockRejectedValueOnce(httpError(502, { code: 'QUIZ_GENERATION_INVALID', message: 'We could not create a valid quiz. Please try again.' }));
    const { onClose } = renderModal();
    fireEvent.change(screen.getByTestId('generate-topic-input'), { target: { value: 'Cells' } });
    submit();
    expect(await screen.findByTestId('generate-error')).toHaveTextContent(/try again/i);
    expect(calls.create).toEqual([]);
    submit();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.create).toHaveLength(1);
  });

  it('saves nothing when the response has no usable questions', async () => {
    generateQuiz.mockResolvedValue({ title: 'Empty', questions: [] } as never);
    renderModal();
    fireEvent.change(screen.getByTestId('generate-topic-input'), { target: { value: 'Cells' } });
    submit();
    expect(await screen.findByTestId('generate-error')).toHaveTextContent(/try again/i);
    expect(calls.create).toEqual([]);
  });

  it('does not generate when the plan limit says no', async () => {
    vi.mocked(checkAndGate).mockResolvedValue(false);
    renderModal();
    fireEvent.change(screen.getByTestId('generate-topic-input'), { target: { value: 'Cells' } });
    submit();
    await waitFor(() => expect(checkAndGate).toHaveBeenCalledWith('quiz', 'quiz_generation'));
    expect(generateQuiz).not.toHaveBeenCalled();
  });

  it('ignores a second submit while generating', async () => {
    let finish: (value: unknown) => void = () => {};
    generateQuiz.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never);
    const { onClose } = renderModal();
    fireEvent.change(screen.getByTestId('generate-topic-input'), { target: { value: 'Cells' } });
    submit();
    await waitFor(() => expect(screen.getByTestId('generate-submit')).toHaveTextContent('Generating…'));
    expect(screen.getByTestId('generate-submit')).toBeDisabled();
    fireEvent.submit(screen.getByTestId('generate-submit').closest('form')!);
    await act(async () => finish(generated));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(generateQuiz).toHaveBeenCalledTimes(1);
    expect(calls.create).toHaveLength(1);
  });
});
