import type { QuizDifficulty, QuizGenerationMode, QuizGenerationParams } from '@/types/quiz.types';

export const MIN_TOPIC_LENGTH = 3;
export const MIN_NOTES_LENGTH = 10;
export const MAX_NOTES_LENGTH = 100_000;
export const MIN_QUESTIONS = 5;
export const MAX_QUESTIONS = 10;

export interface GenerationForm {
  topic: string;
  notes: string;
  fileIds: string[];
  questionCount: string;
  difficulty: QuizDifficulty;
  instructions: string;
}

export type GenerationErrors = Partial<Record<'topic' | 'notes' | 'fileIds' | 'questionCount', string>>;

/** Only the fields of the chosen mode are checked; the others may hold anything. */
export function validateGeneration(mode: QuizGenerationMode, form: GenerationForm): GenerationErrors {
  const errors: GenerationErrors = {};
  if (mode === 'topic' && form.topic.trim().length < MIN_TOPIC_LENGTH) {
    errors.topic = `Enter a topic of at least ${MIN_TOPIC_LENGTH} characters.`;
  }
  if (mode === 'files' && form.fileIds.length === 0) errors.fileIds = 'Choose at least one file.';
  if (mode === 'notes') {
    const length = form.notes.trim().length;
    if (length < MIN_NOTES_LENGTH) errors.notes = `Paste at least ${MIN_NOTES_LENGTH} characters of notes.`;
    else if (form.notes.length > MAX_NOTES_LENGTH) errors.notes = `Notes can be at most ${MAX_NOTES_LENGTH.toLocaleString()} characters.`;
  }
  const count = Number(form.questionCount);
  if (!Number.isInteger(count) || count < MIN_QUESTIONS || count > MAX_QUESTIONS) {
    errors.questionCount = `Choose between ${MIN_QUESTIONS} and ${MAX_QUESTIONS} questions.`;
  }
  return errors;
}

export function buildGenerationParams(mode: QuizGenerationMode, form: GenerationForm): QuizGenerationParams {
  const instructions = form.instructions.trim();
  return {
    type: mode,
    ...(mode === 'topic' ? { topic: form.topic.trim() } : {}),
    ...(mode === 'files' ? { fileIds: form.fileIds } : {}),
    ...(mode === 'notes' ? { content: form.notes.trim() } : {}),
    questionCount: Number(form.questionCount),
    difficulty: form.difficulty,
    ...(instructions ? { customInstructions: instructions } : {}),
    languagePreference: 'auto-detect-default-english',
  };
}

/** What to tell the student when generation fails. */
export function generationErrorMessage(error: unknown): string {
  const response = (error as { response?: { status?: number; data?: { error?: { code?: string; message?: string } } } })?.response;
  if (!response) return "Couldn't reach the server. Check your connection and try again.";
  const code = response.data?.error?.code;
  const message = response.data?.error?.message;
  if (code === 'FILE_TEXT_UNAVAILABLE') {
    return message || "We couldn't read any text from that file. Try a different file, or paste the text as notes.";
  }
  if (code === 'QUIZ_GENERATION_INVALID' || response.status === 502) {
    return "The AI didn't produce a usable quiz this time. Nothing was saved — please try again.";
  }
  if (response.status === 422 || response.status === 400) return message || 'Some of the details are not valid. Check them and try again.';
  return message || "We couldn't generate the quiz. Please try again.";
}

export function initialGenerationForm(preselectedFileId?: string | null): GenerationForm {
  return {
    topic: '',
    notes: '',
    fileIds: preselectedFileId ? [preselectedFileId] : [],
    questionCount: String(MAX_QUESTIONS),
    difficulty: 'medium',
    instructions: '',
  };
}
