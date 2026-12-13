export type GenerationMode = 'topic' | 'files' | 'notes';

export const MIN_CARDS = 5;
export const MAX_CARDS = 15;
export const MIN_TOPIC_LENGTH = 3;
export const MIN_NOTES_LENGTH = 10;

export interface GenerationInput {
  mode: GenerationMode;
  topic: string;
  notes: string;
  fileIds: readonly string[];
  /** As typed in the number field. */
  cardCount: string;
}

export type GenerationProblems = Partial<Record<'topic' | 'notes' | 'fileIds' | 'cardCount', string>>;

/**
 * What is wrong with the form, for the chosen mode only: text left in the
 * topic field never blocks "From notes", and so on.
 */
export function validateGeneration(input: GenerationInput): GenerationProblems {
  const problems: GenerationProblems = {};
  if (input.mode === 'topic' && input.topic.trim().length < MIN_TOPIC_LENGTH) {
    problems.topic = `Enter a topic (at least ${MIN_TOPIC_LENGTH} characters).`;
  }
  if (input.mode === 'notes' && input.notes.trim().length < MIN_NOTES_LENGTH) {
    problems.notes = `Paste some notes (at least ${MIN_NOTES_LENGTH} characters).`;
  }
  if (input.mode === 'files' && input.fileIds.length === 0) {
    problems.fileIds = 'Choose at least one file.';
  }
  const count = Number(input.cardCount);
  if (input.cardCount.trim() === '' || !Number.isInteger(count) || count < MIN_CARDS || count > MAX_CARDS) {
    problems.cardCount = `Choose between ${MIN_CARDS} and ${MAX_CARDS} cards.`;
  }
  return problems;
}
