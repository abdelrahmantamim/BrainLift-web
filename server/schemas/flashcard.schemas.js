import { z } from 'zod';

export const MAX_SOURCE_TEXT = 100_000;
export const MIN_NOTES_LENGTH = 10;

// Clients send '' or null for the sources they are not using.
const blankToUndefined = (value) => (value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value);
const optionalText = (max, label) => z.preprocess(
  blankToUndefined,
  z.string({ invalid_type_error: `${label} must be text` }).max(max, `${label} is too long (maximum ${max} characters)`).optional(),
);

/**
 * `POST /api/flashcards/generate`.
 * A deck is generated from exactly what the student gives: files, a topic, or
 * pasted notes (`notes`; `content` is the older name for the same field).
 */
export const generateFlashcardsSchema = z.object({
  fileId: z.preprocess(blankToUndefined, z.string().uuid('fileId is not a valid id').optional()),
  fileIds: z.preprocess(
    (value) => (value === null ? undefined : value),
    z.array(z.string().uuid('fileIds contains an id that is not valid')).max(10, 'At most 10 files can be used at once').optional(),
  ),
  topic: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    optionalText(500, 'Topic'),
  ),
  notes: optionalText(MAX_SOURCE_TEXT, 'Notes'),
  content: optionalText(MAX_SOURCE_TEXT, 'Notes'),
  numberOfCards: z.preprocess(
    (value) => (value === null || value === '' ? undefined : (typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)),
    z.number({ invalid_type_error: 'numberOfCards must be a number' })
      .int('numberOfCards must be a whole number')
      .min(1, 'numberOfCards must be at least 1')
      .max(50, 'numberOfCards must be at most 50')
      .optional(),
  ),
  customInstructions: optionalText(2000, 'Custom instructions'),
  languagePreference: optionalText(100, 'languagePreference'),
  targetLanguage: optionalText(20, 'targetLanguage'),
  difficulty: z.preprocess(blankToUndefined, z.enum(['easy', 'medium', 'hard'], { message: 'difficulty must be easy, medium or hard' }).optional()),
  category: optionalText(100, 'Category'),
  tags: z.preprocess(
    (value) => (value === null ? undefined : value),
    z.array(z.string().max(50)).max(20).optional(),
  ),
}).superRefine((body, context) => {
  const pasted = body.notes ?? body.content;
  const hasFiles = Boolean(body.fileId) || (body.fileIds?.length ?? 0) > 0;
  if (!hasFiles && !body.topic && !pasted) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: [], message: 'Choose a file, enter a topic, or paste some notes to generate flashcards' });
    return;
  }
  if (pasted && pasted.trim().length < MIN_NOTES_LENGTH) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [body.notes !== undefined ? 'notes' : 'content'],
      message: `Notes must be at least ${MIN_NOTES_LENGTH} characters`,
    });
  }
});

const cardSchema = z.object({
  q: z.string().trim().min(1, 'Every card needs a question').max(2000),
  a: z.string().trim().min(1, 'Every card needs an answer').max(5000),
  page: z.string().max(500).optional().nullable(),
}).passthrough();

/** `POST /api/flashcards/manual` */
export const manualDeckSchema = z.object({
  deckName: z.string({ required_error: 'Deck name and flashcards are required', invalid_type_error: 'Deck name must be text' })
    .trim().min(1, 'Deck name and flashcards are required').max(200, 'Deck name is too long'),
  flashcards: z.array(cardSchema, { required_error: 'Deck name and flashcards are required', invalid_type_error: 'flashcards must be a list' })
    .min(1, 'Deck name and flashcards are required')
    .max(20, 'Maximum 20 flashcards allowed per deck'),
  category: z.string().max(500).optional().nullable(),
  tags: z.array(z.string().max(50)).max(20).optional().nullable(),
});

const MIN_DUE = Date.parse('2000-01-01T00:00:00Z');
const MAX_INTERVAL_DAYS = 36500; // 100 years

/**
 * `PATCH /api/flashcards/cards/:cardId/review` — the schedule a device
 * computed after a review. Bounds are those of the SM-2 variant the apps use
 * (ease factor never below 1.3), with generous ceilings.
 */
export const cardReviewSchema = z.object({
  easeFactor: z.number({ required_error: 'easeFactor is required', invalid_type_error: 'easeFactor must be a number' })
    .finite().min(1.3, 'easeFactor must be at least 1.3').max(5, 'easeFactor must be at most 5'),
  interval: z.number({ required_error: 'interval is required', invalid_type_error: 'interval must be a number' })
    .int('interval must be a whole number of days').min(0, 'interval cannot be negative').max(MAX_INTERVAL_DAYS, 'interval is too large'),
  repetitions: z.number({ required_error: 'repetitions is required', invalid_type_error: 'repetitions must be a number' })
    .int('repetitions must be a whole number').min(0, 'repetitions cannot be negative').max(10000, 'repetitions is too large'),
  nextDue: z.string({ required_error: 'nextDue is required', invalid_type_error: 'nextDue must be a date' })
    .refine((value) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && time >= MIN_DUE && time <= Date.now() + (MAX_INTERVAL_DAYS + 1) * 24 * 60 * 60 * 1000;
    }, 'nextDue is not a valid date')
    .transform((value) => new Date(value).toISOString()),
});

/**
 * A deck / quiz name for pasted notes that came without a topic: the first
 * meaningful line, without list or heading markers, shortened at a word break.
 */
export function titleFromNotes(text, fallback = 'Study Notes') {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((raw) => raw.replace(/^(\s*(#{1,6}|[-*\u2022>]|\d+[.)])\s+)+/, '').replace(/[*_`#]+/g, '').trim())
    .find((candidate) => candidate.length >= 3);
  if (!line) return fallback;
  const sentence = line.split(/(?<=[.!?:])\s/)[0].replace(/[.:;,\s]+$/, '');
  if (sentence.length < 3) return fallback;
  if (sentence.length <= 60) return sentence;
  const cut = sentence.slice(0, 60);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 30 ? cut.slice(0, lastSpace) : cut).trim()}\u2026`;
}
