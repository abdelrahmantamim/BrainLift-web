import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('../api', () => ({ default: api }));

import { describeGenerationFailure, flashcardService, parseShareId } from '../flashcard.service';

beforeEach(() => {
  api.post.mockReset();
  api.get.mockReset();
});

describe('flashcardService.generateFlashcards', () => {
  it('sends pasted notes as `content`, the field the server reads', async () => {
    api.post.mockResolvedValue({ data: { deckId: 'd1', deckName: 'Notes', cardCount: 8 } });
    const result = await flashcardService.generateFlashcards({ mode: 'notes', notes: 'Mitochondria make ATP.', cardCount: 8 });
    expect(result).toEqual({ deckId: 'd1', deckName: 'Notes', cardCount: 8 });
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe('/flashcards/generate');
    expect(body).toMatchObject({ content: 'Mitochondria make ATP.', numberOfCards: 8 });
    expect(body.topic).toBeUndefined();
    expect(body.fileIds).toBeUndefined();
    expect(body).not.toHaveProperty('notes');
  });

  it('sends only what belongs to the chosen mode', async () => {
    api.post.mockResolvedValue({ data: {} });
    await flashcardService.generateFlashcards({ mode: 'topic', topic: 'Cells', notes: 'left over', fileIds: ['f1'], cardCount: 5 });
    expect(api.post.mock.calls[0][1]).toMatchObject({ topic: 'Cells', content: undefined, fileIds: undefined });
    await flashcardService.generateFlashcards({ mode: 'files', topic: 'left over', fileIds: ['f1', 'f2'], cardCount: 5 });
    expect(api.post.mock.calls[1][1]).toMatchObject({ topic: undefined, content: undefined, fileIds: ['f1', 'f2'] });
  });
});

describe('flashcardService sharing', () => {
  it('imports a shared deck by id', async () => {
    api.post.mockResolvedValue({ data: {} });
    await flashcardService.importDeck('abc123');
    expect(api.post).toHaveBeenCalledWith('/share/import-by-id', { contentId: 'abc123', contentType: 'flashcards' });
  });

  it('reads a shared deck for the public page', async () => {
    api.get.mockResolvedValue({ data: { id: 'd1', cards: [] } });
    await expect(flashcardService.getSharedDeck('abc123')).resolves.toEqual({ id: 'd1', cards: [] });
    expect(api.get).toHaveBeenCalledWith('/share/flashcards/abc123');
  });
});

describe('describeGenerationFailure', () => {
  const failure = (status: number, data: unknown) => ({ response: { status, data } });

  it('shows the server message of a 422 as it is', () => {
    const message = "We couldn't read any text from notes.pdf. Try a different file.";
    expect(describeGenerationFailure(failure(422, { error: { message, code: 'FILE_TEXT_UNAVAILABLE' } }))).toEqual({
      message,
      code: 'FILE_TEXT_UNAVAILABLE',
      reachedServer: true,
    });
  });

  it('shows a validation message of a 400', () => {
    expect(describeGenerationFailure(failure(400, { error: { message: 'Topic is too long' } })).message).toBe('Topic is too long');
  });

  it('says that the server has no AI instead of asking to try again', () => {
    const message = 'AI features are not configured on this server.';
    expect(describeGenerationFailure(failure(503, { error: { message, code: 'AI_NOT_CONFIGURED' } }))).toEqual({
      message,
      code: 'AI_NOT_CONFIGURED',
      reachedServer: true,
    });
    // Any other 503 (the server cannot reach its database) keeps the plain sentence.
    expect(describeGenerationFailure(failure(503, { error: { message: 'pool exhausted', code: 'SERVICE_UNAVAILABLE' } })).message).toBe(
      'The flashcards could not be generated. Please try again.',
    );
  });

  it('does not show internals of a server error', () => {
    const described = describeGenerationFailure(failure(500, { error: { message: 'ECONNRESET at pool.js:41' } }));
    expect(described.message).not.toContain('ECONNRESET');
    expect(described.reachedServer).toBe(true);
  });

  it('says a connection is needed when no response came back', () => {
    expect(describeGenerationFailure(new Error('Network Error'))).toMatchObject({ reachedServer: false });
    expect(describeGenerationFailure(new Error('Network Error')).message).toMatch(/connection/i);
  });
});

describe('parseShareId', () => {
  it('takes a bare id or pulls it out of a share link', () => {
    expect(parseShareId('  abc123 ')).toBe('abc123');
    expect(parseShareId('https://app.example.com/share/flashcards/abc123')).toBe('abc123');
    expect(parseShareId('https://app.example.com/share/preview/flashcards/abc-123?utm=x#top')).toBe('abc-123');
  });
});
