import api from '@/services/api';
import type { GeneratedQuiz, QuizGenerationParams } from '@/types/quiz.types';

/**
 * Only what needs a connection lives here: AI generation and sharing/import.
 * Listing, reading, creating, editing, deleting and attempts all go through
 * the offline-first data layer (`@/sync`).
 */
class QuizService {
  /**
   * Generate a quiz with AI. The server does NOT save it; the caller stores
   * the result with `sync.quizzes.create`, which is the one and only save.
   */
  async generateQuiz(params: QuizGenerationParams): Promise<GeneratedQuiz> {
    // Generation regularly takes longer than the client's default timeout.
    const { data } = await api.post('/quiz/generate', params, { timeout: 120000 });
    return data;
  }

  /** Import a shared quiz by id. The server saves it; follow with `sync.requestSync()`. */
  async importQuiz(shareId: string): Promise<{ id?: string; title?: string }> {
    const { data } = await api.post('/share/import-by-id', {
      contentId: shareId,
      contentType: 'quiz',
    });
    return data?.quiz || data || {};
  }

  /** Public preview of a shared quiz. */
  async getSharedQuiz(shareId: string): Promise<unknown> {
    const { data } = await api.get(`/quiz/shared/${shareId}`);
    return data;
  }

}

export const quizService = new QuizService();
