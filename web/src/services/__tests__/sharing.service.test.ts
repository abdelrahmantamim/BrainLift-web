import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('@/services/api', () => ({ default: api }));

import { buildSharePreviewUrl, buildShareUrl, sharingService } from '../sharing.service';

// What the server answers with: links built from the host it was configured for.
const serverResponse = {
  success: true,
  shareId: 'abc1234567',
  shareUrl: 'https://configured-elsewhere.example.com/share/quiz/abc1234567',
  previewUrl: 'https://configured-elsewhere.example.com/share/preview/quiz/abc1234567',
  qrCodeUrl: 'https://api.example.com/api/qr/abc1234567/branded',
};

describe('sharingService', () => {
  const origin = window.location.origin;

  beforeEach(() => {
    vi.clearAllMocks();
    api.post.mockResolvedValue({ data: serverResponse });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds share links from the origin the app is open on', () => {
    expect(origin).toMatch(/^https?:\/\//);
    expect(buildShareUrl('quiz', 'abc1234567')).toBe(`${origin}/share/quiz/abc1234567`);
    expect(buildShareUrl('flashcards', 'abc1234567')).toBe(`${origin}/share/flashcards/abc1234567`);
    expect(buildShareUrl('message', 'abc1234567')).toBe(`${origin}/share/message/abc1234567`);
    expect(buildSharePreviewUrl('quiz', 'abc1234567')).toBe(`${origin}/share/preview/quiz/abc1234567`);
  });

  it('keeps an unusual share id inside its path segment', () => {
    expect(buildShareUrl('quiz', 'a/b?c')).toBe(`${origin}/share/quiz/a%2Fb%3Fc`);
  });

  it.each([
    ['quiz', () => sharingService.shareQuiz('quiz-1', { expiresIn: 24 }), 'quiz-1'],
    ['flashcards', () => sharingService.shareFlashcards('deck-1', { expiresIn: 24 }), 'deck-1'],
    ['message', () => sharingService.shareMessage('message-1', { expiresIn: 24 }), 'message-1'],
  ] as const)('shares a %s with a link on this origin, not the host the server was configured for', async (type, share, contentId) => {
    const result = await share();

    expect(api.post).toHaveBeenCalledWith('/share/create', {
      contentType: type,
      contentId,
      settings: { expiresIn: 24 },
    });
    expect(result.shareId).toBe('abc1234567');
    expect(result.shareUrl).toBe(`${origin}/share/${type}/abc1234567`);
    expect(result.shareUrl).not.toContain('configured-elsewhere');
    expect(result.previewUrl ?? '').not.toContain('configured-elsewhere');
    expect(result.qrCodeUrl).toBe(serverResponse.qrCodeUrl);
  });

  it('sends empty settings when no options are chosen', async () => {
    await sharingService.shareQuiz('quiz-1');

    expect(api.post).toHaveBeenCalledWith('/share/create', expect.objectContaining({ settings: {} }));
  });

  it('never lets a failed tracking call reach the student', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    api.post.mockRejectedValue(new Error('Network Error'));

    await expect(sharingService.trackEvent('abc1234567', 'copy_link', { platform: 'web' })).resolves.toBeUndefined();

    expect(api.post).toHaveBeenCalledWith(
      '/share/track',
      expect.objectContaining({ shareId: 'abc1234567', eventType: 'copy_link' }),
      expect.objectContaining({ silent: true }),
    );
    expect(consoleError).toHaveBeenCalled();
  });

  it('adds tracking parameters to a link without losing the rest of it', () => {
    const url = new URL(sharingService.generateTrackableUrl(`${origin}/share/quiz/abc1234567`, 'whatsapp'));

    expect(url.pathname).toBe('/share/quiz/abc1234567');
    expect(url.searchParams.get('utm_source')).toBe('whatsapp');
    expect(url.searchParams.get('utm_medium')).toBe('share');
  });
});
