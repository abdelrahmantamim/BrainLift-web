// Decks and cards as the app stores them are `Deck` and `Card` from `@/sync`.
// What is left here are the shapes of the online-only flashcard endpoints.

/** A card as the share endpoint returns it. */
export interface Flashcard {
  id: string;
  question: string;
  answer: string;
  citation?: string;
  nextDue?: string;
  easeFactor: number;
  interval: number;
  repetitions: number;
}

/** A deck summary as older list endpoints return it (kept for the PWA cache routing tests). */
export interface FlashcardDeck {
  id: string;
  name: string;
  fileId?: string;
  fileName?: string;
  cardCount: number;
  dueCount: number;
  createdAt: string;
  lastReviewed?: string;
  category?: string;
  tags?: string[];
}

/** `GET /share/flashcards/:shareId`. */
export interface DeckWithCards {
  deck: {
    id: string;
    name: string;
    fileName?: string;
    createdAt: string;
    lastReviewed?: string;
  };
  cards: Flashcard[];
}

/** `POST /flashcards/generate`. Exactly one of topic / fileIds / notes is used, chosen by `mode`. */
export interface FlashcardGenerationParams {
  mode: 'files' | 'topic' | 'notes';
  topic?: string;
  fileIds?: string[];
  /** Pasted notes; sent to the server as `content`. */
  notes?: string;
  cardCount?: number;
  additionalContext?: string;
  difficulty?: 'easy' | 'medium' | 'hard';
}

export interface SpacedRepetitionResult {
  easeFactor: number;
  interval: number;
  repetitions: number;
  nextDue: string;
}
