// Quiz and question shapes come from the offline-first data layer; this file
// only adds what the quiz screens need on top (generation params, labels).
export type { Quiz, QuizQuestion, QuizStats, QuizPatch, NewQuizInput } from '@/sync/contract';

export type QuizDifficulty = 'easy' | 'medium' | 'hard';

export type QuizGenerationMode = 'topic' | 'files' | 'notes';

/** Body of `POST /quiz/generate` (online only). */
export interface QuizGenerationParams {
  type: QuizGenerationMode;
  topic?: string;
  /** Pasted notes when `type` is `'notes'`. */
  content?: string;
  fileIds?: string[];
  questionCount: number;
  difficulty: QuizDifficulty;
  customInstructions?: string;
  languagePreference?: string;
}

/** What `POST /quiz/generate` returns: a quiz that has NOT been saved. */
export interface GeneratedQuiz {
  title: string;
  description?: string | null;
  questions: Array<{ question: string; options: string[]; correctAnswer: number; explanation?: string }>;
  difficulty?: QuizDifficulty | null;
  category?: string | null;
  tags?: string[];
}

export const QUIZ_CATEGORIES = [
  { id: 'general', name: 'General', icon: '🎯', gradient: 'bg-pg-indigo/20' },
  { id: 'science', name: 'Science', icon: '🔬', gradient: 'bg-pg-teal/20' },
  { id: 'math', name: 'Math', icon: '🔢', gradient: 'bg-pg-lilac/20' },
  { id: 'history', name: 'History', icon: '📚', gradient: 'bg-pg-coral/20' },
  { id: 'language', name: 'Language', icon: '🌍', gradient: 'bg-pg-yellow/20' },
  { id: 'programming', name: 'Programming', icon: '💻', gradient: 'bg-pg-teal/20' },
] as const;

export interface CategoryInfo {
  id: string;
  name: string;
  icon: string;
  gradient: string;
}

/**
 * Label, icon and tint for a category. A category this app does not know
 * (set on another device, imported, or generated) keeps its own name instead
 * of being relabelled "General".
 */
export function getCategoryInfo(category: string | null | undefined): CategoryInfo | null {
  const id = (category ?? '').trim();
  if (!id) return null;
  const known = QUIZ_CATEGORIES.find((c) => c.id === id.toLowerCase());
  if (known) return known;
  return { id, name: id.charAt(0).toUpperCase() + id.slice(1), icon: '🏷️', gradient: 'bg-pg-navy/10' };
}

/** Options for a category `Select`, keeping an unknown current value selectable. */
export function categoryOptions(current?: string | null): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = QUIZ_CATEGORIES.map((c) => ({ value: c.id, label: c.name }));
  const info = getCategoryInfo(current);
  // Compared against the stored value itself so a value that differs only in
  // case still has a matching option and the dropdown never shows blank.
  if (info && current && !options.some((o) => o.value === current)) options.push({ value: current, label: info.name });
  return options;
}

export const DIFFICULTY_CONFIG = {
  easy: { label: 'Easy', color: 'text-green-500', bgColor: 'bg-green-500/20' },
  medium: { label: 'Medium', color: 'text-yellow-500', bgColor: 'bg-yellow-500/20' },
  hard: { label: 'Hard', color: 'text-red-500', bgColor: 'bg-red-500/20' },
} as const;

export const DIFFICULTY_OPTIONS: Array<{ value: QuizDifficulty; label: string }> = [
  { value: 'easy', label: 'Easy' },
  { value: 'medium', label: 'Medium' },
  { value: 'hard', label: 'Hard' },
];

export function isQuizDifficulty(value: unknown): value is QuizDifficulty {
  return value === 'easy' || value === 'medium' || value === 'hard';
}

/** Best score as a whole percentage, the same in every view. `null` when never attempted. */
export function formatBestScore(quiz: { stats?: { bestScore: number | null } | null }): string | null {
  const best = quiz.stats?.bestScore;
  if (best === null || best === undefined || !Number.isFinite(best)) return null;
  return `${Math.round(Math.min(100, Math.max(0, best)))}%`;
}
