import axios from '@/services/api';

export interface ShareResponse {
  shareId: string;
  shareUrl: string;
  previewUrl?: string;
  expiresAt?: string;
  qrCodeUrl?: string;
  deepLink?: string;
}

// Raw shape of POST /share/create's response. The server also returns
// `shareUrl`/`previewUrl` built from its own configured web host; the links
// shown to the student are built from this app's origin instead (see
// `buildShareUrl`), so only `shareId`, `deepLink` and `qrCodeUrl` are used.
interface ShareCreateApiResponse {
  shareId: string;
  shareUrl?: string;
  previewUrl?: string;
  deepLink?: string;
  qrCodeUrl?: string;
}

export interface ShareOptions {
  expiresIn?: number;    // hours until the link expires
  requiresAuth?: boolean; // recipient must be signed in to import
  maxImports?: number;    // cap on number of imports
}

// Matches the ALLOWED_EVENT_TYPES allowlist in server/routes/share.routes.js
// POST /share/track.
export type ShareTrackEventType = 'view' | 'click' | 'import' | 'share' | 'copy_link' | 'preview';

type ShareContentType = 'quiz' | 'flashcards' | 'message' | 'content';

/**
 * Where the app is being used right now. Share links are built from it and
 * never from a fixed host, so a link made on a self-hosted or staging copy
 * opens that copy, not someone else's site.
 */
function appOrigin(): string {
  return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
}

export function buildShareUrl(type: ShareContentType, shareId: string): string {
  return `${appOrigin()}/share/${type}/${encodeURIComponent(shareId)}`;
}

export function buildSharePreviewUrl(type: ShareContentType, shareId: string): string {
  return `${appOrigin()}/share/preview/${type}/${encodeURIComponent(shareId)}`;
}

class SharingService {

  /**
   * Share a quiz
   */
  async shareQuiz(quizId: string, options?: ShareOptions): Promise<ShareResponse> {
    const { data } = await axios.post<ShareCreateApiResponse>('/share/create', {
      contentType: 'quiz',
      contentId: quizId,
      settings: options ?? {},
    });

    return {
      ...data,
      shareUrl: buildShareUrl('quiz', data.shareId),
      previewUrl: buildSharePreviewUrl('quiz', data.shareId),
      qrCodeUrl: data.qrCodeUrl,
    };
  }

  /**
   * Share a flashcard deck
   */
  async shareFlashcards(deckId: string, options?: ShareOptions): Promise<ShareResponse> {
    const { data } = await axios.post<ShareCreateApiResponse>('/share/create', {
      contentType: 'flashcards',
      contentId: deckId,
      settings: options ?? {},
    });

    return {
      ...data,
      shareUrl: buildShareUrl('flashcards', data.shareId),
      previewUrl: buildSharePreviewUrl('flashcards', data.shareId),
      qrCodeUrl: data.qrCodeUrl,
    };
  }

  /**
   * Share a chat message or conversation
   */
  async shareMessage(messageId: string, options?: ShareOptions): Promise<ShareResponse> {
    const { data } = await axios.post<ShareCreateApiResponse>('/share/create', {
      contentType: 'message',
      contentId: messageId,
      settings: options ?? {},
    });

    return {
      ...data,
      shareUrl: buildShareUrl('message', data.shareId),
      previewUrl: undefined,
      qrCodeUrl: data.qrCodeUrl,
    };
  }

  /**
   * Share selected content
   */
  async shareContent(content: string, title: string, options?: ShareOptions): Promise<ShareResponse> {
    const { data } = await axios.post<ShareCreateApiResponse>('/share/create', {
      contentType: 'content',
      contentId: `temp_${Date.now()}`,
      title,
      description: content,
      settings: options ?? {},
    });

    return {
      ...data,
      shareUrl: buildShareUrl('content', data.shareId),
      previewUrl: undefined,
      qrCodeUrl: data.qrCodeUrl,
    };
  }

  /**
   * Get shared content by ID
   */
  async getSharedContent<T = unknown>(shareId: string, password?: string): Promise<T> {
    const { data } = await axios.get<T>(`/share/${shareId}`, {
      params: password ? { password } : undefined,
    });

    return data;
  }

  /**
   * Delete a share
   */
  async deleteShare(shareId: string): Promise<void> {
    await axios.delete(`/share/${shareId}`);
  }

  /**
   * Copy share URL to clipboard
   */
  async copyShareUrl(shareUrl: string): Promise<void> {
    await navigator.clipboard.writeText(shareUrl);
  }

  /**
   * Track a share event (fire-and-forget — failures shouldn't break the UI).
   */
  async trackEvent(
    shareId: string,
    eventType: ShareTrackEventType,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    try {
      // Background bookkeeping: a failure must not show the student an error.
      await axios.post(
        '/share/track',
        {
          shareId,
          eventType,
          metadata,
          platform: 'web',
        },
        { silent: true },
      );
    } catch (error) {
      console.error('[SharingService] Failed to track share event:', error);
      // Don't throw — tracking failures shouldn't break the app
    }
  }

  /**
   * Generate a shareable link with tracking
   */
  generateTrackableUrl(shareUrl: string, source?: string): string {
    const url = new URL(shareUrl);
    if (source) {
      url.searchParams.append('utm_source', source);
    }
    url.searchParams.append('utm_medium', 'share');
    return url.toString();
  }
}

export const sharingService = new SharingService();
