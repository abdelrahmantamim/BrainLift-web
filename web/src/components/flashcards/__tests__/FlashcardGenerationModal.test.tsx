import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FakeSync } from '@/components/flashcards/testing/fakeSync';

const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
vi.mock('@/sync', async () => {
  const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
  fake.current = createFakeSync();
  return fake.current.module;
});
const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/services/api', () => ({ default: api }));
const files = vi.hoisted(() => ({ getFiles: vi.fn() }));
vi.mock('@/services/file.service', () => ({ fileService: files }));
const limits = vi.hoisted(() => ({ checkAndGate: vi.fn(), invalidateCache: vi.fn() }));
vi.mock('@/utils/limits', () => limits);
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { FlashcardGenerationModal } from '../FlashcardGenerationModal';

const onClose = vi.fn();
const open = (props: Partial<Parameters<typeof FlashcardGenerationModal>[0]> = {}) =>
  render(<FlashcardGenerationModal isOpen onClose={onClose} {...props} />);
const body = () => api.post.mock.calls[0][1] as Record<string, unknown>;

beforeEach(() => {
  fake.current.reset();
  onClose.mockReset();
  api.post.mockReset().mockResolvedValue({ data: { deckId: 'd1', deckName: 'Deck', cardCount: 10 } });
  files.getFiles.mockReset().mockResolvedValue([
    { id: 'f1', fileName: 'notes.pdf' },
    { id: 'f2', fileName: 'slides.pptx' },
  ]);
  limits.checkAndGate.mockReset().mockResolvedValue(true);
  toast.error.mockReset();
  toast.success.mockReset();
});

describe('FlashcardGenerationModal', () => {
  it('renders nothing while closed', () => {
    render(<FlashcardGenerationModal isOpen={false} onClose={onClose} />);
    expect(screen.queryByTestId('generate-dialog')).not.toBeInTheDocument();
  });

  it('generates from a topic, asks sync to fetch the new deck and closes', async () => {
    const user = userEvent.setup();
    open();
    await user.type(screen.getByTestId('generate-topic'), 'Cell biology');
    await user.click(screen.getByTestId('generate-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][0]).toBe('/flashcards/generate');
    expect(body()).toMatchObject({ topic: 'Cell biology', numberOfCards: 10 });
    expect(body().content).toBeUndefined();
    expect(fake.current.callsTo('requestSync')).toHaveLength(1);
  });

  it('sends pasted notes as `content`, even with an empty topic field', async () => {
    const user = userEvent.setup();
    open({ defaultMode: 'notes' });
    await user.type(screen.getByTestId('generate-notes'), 'Mitochondria make ATP from glucose.');
    await user.click(screen.getByTestId('generate-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(body()).toMatchObject({ content: 'Mitochondria make ATP from glucose.' });
    expect(body().topic).toBeUndefined();
    expect(body()).not.toHaveProperty('notes');
  });

  it('generates from chosen files, with a preselected file already ticked', async () => {
    const user = userEvent.setup();
    open({ preselectedFileId: 'f2' });
    const boxes = await screen.findAllByTestId('generate-file');
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([false, true]);
    await user.click(boxes[0]);
    await user.click(screen.getByTestId('generate-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(body().fileIds).toEqual(['f2', 'f1']);
    expect(body().topic).toBeUndefined();
  });

  it('validates the chosen mode only, next to the field, without calling the server', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByTestId('generate-submit'));
    expect(screen.getByTestId('generate-problem')).toHaveTextContent(/topic/i);

    await user.click(screen.getByTestId('generate-mode-notes'));
    expect(screen.queryByTestId('generate-problem')).not.toBeInTheDocument();
    await user.type(screen.getByTestId('generate-notes'), 'short');
    await user.click(screen.getByTestId('generate-submit'));
    expect(screen.getByTestId('generate-problem')).toHaveTextContent(/notes/i);

    await user.click(screen.getByTestId('generate-mode-files'));
    await screen.findAllByTestId('generate-file');
    await user.click(screen.getByTestId('generate-submit'));
    expect(screen.getByTestId('generate-problem')).toHaveTextContent(/at least one file/i);

    await user.click(screen.getByTestId('generate-mode-topic'));
    await user.type(screen.getByTestId('generate-topic'), 'Cells');
    await user.clear(screen.getByTestId('generate-count'));
    await user.type(screen.getByTestId('generate-count'), '40');
    await user.click(screen.getByTestId('generate-submit'));
    expect(screen.getByTestId('generate-problem')).toHaveTextContent(/between 5 and 15/i);
    expect(api.post).not.toHaveBeenCalled();
    expect(limits.checkAndGate).not.toHaveBeenCalled();
  });

  it('explains that it needs a connection and cannot be submitted offline', async () => {
    const user = userEvent.setup();
    fake.current.setOnline(false);
    open();
    expect(screen.getByTestId('offline-notice')).toHaveTextContent(/needs a connection/i);
    expect(screen.getByTestId('generate-submit')).toBeDisabled();
    await user.type(screen.getByTestId('generate-topic'), 'Cell biology{Enter}');
    expect(api.post).not.toHaveBeenCalled();

    act(() => fake.current.setOnline(true));
    expect(screen.queryByTestId('offline-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('generate-submit')).toBeEnabled();
  });

  it('shows the message of a FILE_TEXT_UNAVAILABLE refusal as it is, once, and keeps the form', async () => {
    const user = userEvent.setup();
    const message = "We couldn't read any text from notes.pdf. Try a text-based file.";
    api.post.mockRejectedValue({ response: { status: 422, data: { error: { message, code: 'FILE_TEXT_UNAVAILABLE' } } } });
    open({ preselectedFileId: 'f1' });
    await screen.findAllByTestId('generate-file');
    await user.click(screen.getByTestId('generate-submit'));
    expect(await screen.findByTestId('generate-error')).toHaveTextContent(message);
    expect(toast.error).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(fake.current.callsTo('requestSync')).toHaveLength(0);
    expect(screen.getByTestId('generate-submit')).toBeEnabled();
  });

  it('does not show server internals for other failures', async () => {
    const user = userEvent.setup();
    api.post.mockRejectedValue({ response: { status: 500, data: { error: { message: 'ECONNRESET pool.js:41' } } } });
    open();
    await user.type(screen.getByTestId('generate-topic'), 'Cells');
    await user.click(screen.getByTestId('generate-submit'));
    const shown = await screen.findByTestId('generate-error');
    expect(shown).not.toHaveTextContent('ECONNRESET');
    expect(shown).toHaveTextContent(/try again/i);
  });

  it('stops at the plan limit without calling the server', async () => {
    const user = userEvent.setup();
    limits.checkAndGate.mockResolvedValue(false);
    open();
    await user.type(screen.getByTestId('generate-topic'), 'Cells');
    await user.click(screen.getByTestId('generate-submit'));
    await waitFor(() => expect(limits.checkAndGate).toHaveBeenCalled());
    expect(api.post).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
