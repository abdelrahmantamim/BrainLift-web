import type { AxiosError } from 'axios';
import api from './api';
import type { DeckWithCards, FlashcardGenerationParams } from '@/types/flashcard.types';

/**
 * The flashcard calls that need the server. Decks, cards, reviews and study
 * sessions are local-first and go through `@/sync`; only AI generation and
 * sharing/importing are online-only (docs/OFFLINE_SYNC.md §10).
 */
class FlashcardService {
  /** Generate a deck with AI. The new deck reaches the device through sync. */
  async generateFlashcards(
    params: FlashcardGenerationParams,
  ): Promise<{ deckId: string; deckName: string; cardCount: number }> {
    const response = await api.post<{ deckId: string; deckName: string; cardCount: number }>('/flashcards/generate', {
      topic: params.mode === 'topic' ? params.topic : undefined,
      fileIds: params.mode === 'files' ? params.fileIds : undefined,
      // Pasted notes travel as `content`, the field the server reads.
      content: params.mode === 'notes' ? params.notes : undefined,
      numberOfCards: params.cardCount || 15,
      customInstructions: params.additionalContext,
      difficulty: params.difficulty || 'medium',
      languagePreference: 'auto-detect-default-english',
    });
    return response.data;
  }

  /** Import a deck someone shared, by its share id or link. */
  async importDeck(shareId: string): Promise<void> {
    await api.post('/share/import-by-id', { contentId: shareId, contentType: 'flashcards' });
  }

  /** A shared deck, for the public share page. */
  async getSharedDeck(shareId: string): Promise<DeckWithCards> {
    const response = await api.get<DeckWithCards>(`/share/flashcards/${shareId}`);
    return response.data;
  }
}

export const flashcardService = new FlashcardService();

export interface GenerationFailure {
  /** What to show in the dialog. */
  message: string;
  code?: string;
  /** False when no response came back at all (offline, timeout). */
  reachedServer: boolean;
}

const GENERIC_FAILURE = 'The flashcards could not be generated. Please try again.';

/**
 * Turns a failed generation request into something specific to show. A 422
 * carries a message written for the student (for example
 * `FILE_TEXT_UNAVAILABLE`: "We couldn't read any text from …") and is shown
 * as it is, and so is the answer of a server that runs without AI
 * (`AI_NOT_CONFIGURED`: trying again would not help); anything else gets a
 * plain sentence.
 */
export function describeGenerationFailure(error: unknown): GenerationFailure {
  const response = (error as AxiosError<{ error?: { message?: string; code?: string }; message?: string }>)?.response;
  if (!response) {
    return { message: 'Generating flashcards needs a connection. Check it and try again.', reachedServer: false };
  }
  const body = response.data;
  const code = body?.error?.code;
  const serverMessage = body?.error?.message || body?.message;
  if (serverMessage && (response.status === 422 || response.status === 400 || code === 'FILE_TEXT_UNAVAILABLE' || code === 'AI_NOT_CONFIGURED')) {
    return { message: serverMessage, code, reachedServer: true };
  }
  return { message: GENERIC_FAILURE, code, reachedServer: true };
}

/** A pasted share link or a bare id → the id. */
export function parseShareId(input: string): string {
  const trimmed = input.trim();
  const fromLink = trimmed.match(/\/share\/(?:preview\/)?flashcards\/([^/?#\s]+)/i);
  return fromLink ? fromLink[1] : trimmed;
}
