/**
 * Where the student is in "browse all cards" mode. Kept in the draft
 * `flashcard-review:<deckId>`; browsing never changes a card's schedule.
 */
export interface ReviewDraft {
  v: 1;
  /** The card being shown. An id, not an index, so it survives cards being added or removed. */
  cardId: string | null;
  side: 'front' | 'back';
  /** A shuffled viewing order (card ids), or null for the deck's own order. Never saved to the deck. */
  order: string[] | null;
}

export const INITIAL_REVIEW: ReviewDraft = { v: 1, cardId: null, side: 'front', order: null };

export const reviewDraftKey = (deckId: string): string => `flashcard-review:${deckId}`;

export function isReviewDraft(value: unknown): value is ReviewDraft {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as ReviewDraft;
  return (
    draft.v === 1 &&
    (draft.cardId === null || typeof draft.cardId === 'string') &&
    (draft.side === 'front' || draft.side === 'back') &&
    (draft.order === null || Array.isArray(draft.order))
  );
}

/**
 * The cards in viewing order and the position of the current one. Cards the
 * saved order does not know (added since) go to the end; ids that no longer
 * exist are skipped.
 */
export function resolveReview<T extends { id: string }>(
  cards: readonly T[],
  draft: ReviewDraft,
): { cards: T[]; index: number } {
  let ordered: T[] = cards.slice();
  if (draft.order) {
    const byId = new Map(cards.map((card) => [card.id, card]));
    const seen = new Set<string>();
    const first: T[] = [];
    for (const id of draft.order) {
      const card = byId.get(id);
      if (card && !seen.has(id)) {
        seen.add(id);
        first.push(card);
      }
    }
    ordered = [...first, ...cards.filter((card) => !seen.has(card.id))];
  }
  const found = draft.cardId ? ordered.findIndex((card) => card.id === draft.cardId) : -1;
  return { cards: ordered, index: found === -1 ? 0 : found };
}

/** A new random viewing order that differs from the current one when it can. */
export function shuffledOrder(ids: readonly string[], random: () => number = Math.random): string[] {
  const result = ids.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  if (result.length > 1 && result.every((id, index) => id === ids[index])) {
    [result[0], result[1]] = [result[1], result[0]];
  }
  return result;
}
