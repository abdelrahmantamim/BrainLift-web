import { z } from 'zod';

export const MAX_QUIZ_SOURCE_TEXT = 100_000;
export const MIN_QUIZ_NOTES_LENGTH = 10;

const blankToUndefined = (value) => (value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value);

/**
 * `POST /api/quiz/generate`.
 * `type` says what the quiz is made from: a `topic`, uploaded `files`
 * (`fileIds`), or pasted `notes` (`content`; `notes` is accepted as well).
 * When `type` is missing it is worked out from the fields that are present.
 */
export const generateQuizSchema = z.object({
  type: z.enum(['topic', 'files', 'notes']).optional(),
  topic: z.preprocess(blankToUndefined, z.string().max(500).optional()),
  content: z.preprocess(blankToUndefined, z.string().max(MAX_QUIZ_SOURCE_TEXT, 'Notes are too long').optional()),
  notes: z.preprocess(blankToUndefined, z.string().max(MAX_QUIZ_SOURCE_TEXT, 'Notes are too long').optional()),
  fileIds: z.preprocess((value) => (value === null ? undefined : value), z.array(z.string()).max(10).optional()),
  questionCount: z.number().int().min(1).max(50).optional().default(10),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional().default('medium'),
  customInstructions: z.string().max(2000).optional(),
  languagePreference: z.string().optional(),
  detectedLanguage: z.any().optional(),
  targetLanguage: z.string().optional(),
}).passthrough().superRefine((body, context) => {
  const pasted = body.notes ?? (body.type === 'notes' ? body.content : undefined);
  const hasFiles = (body.fileIds?.length ?? 0) > 0;
  const type = body.type ?? (hasFiles ? 'files' : body.topic ? 'topic' : (body.notes ?? body.content) ? 'notes' : undefined);
  const fail = (path, message) => context.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (!type) return fail([], 'Enter a topic, choose files, or paste some notes to generate a quiz');
  if (type === 'topic' && !body.topic) return fail(['topic'], 'A topic is required');
  if (type === 'files' && !hasFiles) return fail(['fileIds'], 'Choose at least one file');
  if (type === 'notes') {
    const text = pasted ?? body.content;
    if (!text || text.trim().length < MIN_QUIZ_NOTES_LENGTH) {
      return fail([body.notes !== undefined ? 'notes' : 'content'], `Notes must be at least ${MIN_QUIZ_NOTES_LENGTH} characters`);
    }
  }
  return undefined;
}).transform((body) => {
  const hasFiles = (body.fileIds?.length ?? 0) > 0;
  const type = body.type ?? (hasFiles ? 'files' : body.topic ? 'topic' : 'notes');
  // One name for pasted notes from here on.
  return type === 'notes' ? { ...body, type, content: body.notes ?? body.content, notes: undefined } : { ...body, type };
});

/** `PATCH /api/quiz/:quizId` — only these fields can be changed, and at least one must be present. */
export const updateQuizSchema = z.object({
  title: z.string().trim().min(1, 'Title cannot be empty').max(300).optional(),
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
}).refine((body) => Object.values(body).some((value) => value !== undefined), { message: 'Nothing to update' });

export const saveQuizSchema = z.object({
  title: z.string().max(300).optional(),
  description: z.string().max(2000).optional().nullable(),
  questions: z.array(z.object({
    id: z.union([z.string(), z.number()]).optional(),
    question: z.string(),
    options: z.array(z.string()).min(2).max(6),
    correctAnswer: z.number().int().min(0),
    explanation: z.string().optional(),
  }).passthrough()).min(1, 'At least one question is required'),
  source: z.string().optional(),
  sourceData: z.any().optional(),
  tags: z.array(z.string()).optional(),
  category: z.string().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
}).passthrough();

export const manualQuizSchema = z.object({
  title: z.string().max(300).optional(),
  description: z.string().max(2000).optional(),
  questions: z.array(z.object({
    question: z.string(),
    options: z.array(z.string()).min(2).max(6),
    correctAnswer: z.number().int().min(0),
    explanation: z.string().optional(),
  }).passthrough()).min(1, 'At least one question is required'),
  questionCount: z.number().optional(),
  tags: z.array(z.string()).optional(),
  category: z.string().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
}).passthrough();

export const quizAttemptSchema = z.object({
  // Chosen by the device so a retried request is recorded once.
  attemptId: z.string().uuid('attemptId must be a UUID').optional(),
  score: z.number().min(0).max(100),
  totalQuestions: z.number().int().min(1).max(500),
  answers: z.array(z.any()).max(500).optional(),
  timeSpent: z.number().min(0).optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  quizTitle: z.string().optional(),
}).passthrough();
