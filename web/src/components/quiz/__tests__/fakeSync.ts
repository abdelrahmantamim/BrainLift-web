/**
 * In-memory stand-in for `@/sync`, for unit tests of the quiz screens:
 *
 *   vi.mock('@/sync', async () => await import('@/components/quiz/__tests__/fakeSync'));
 *
 * It keeps the same promises as the contract — mutations resolve once the
 * change is "stored", hooks re-render right after — plus a few controls on
 * `fake` to seed data, hold writes open and make them fail.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Live, NewQuizInput, Quiz, QuizAttemptInput, QuizPatch, SyncConflict, SyncStatus } from '@/sync/contract';

export type * from '@/sync/contract';

export interface ResumeItem {
  kind: 'quiz' | 'flashcards';
  id: string;
  title: string;
  detail: string;
  href: string;
  updatedAt: number;
}

const listeners = new Set<() => void>();
let version = 0;
let quizzes = new Map<string, Quiz>();
let drafts = new Map<string, { value: unknown }>();
let resume: ResumeItem[] = [];
let online = true;
let loaded = true;
let draftsReady = true;
let nextId = 1;
let gate: Promise<void> | null = null;
let failWrites: Error | null = null;

function emit(): void {
  version += 1;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}

async function write(): Promise<void> {
  if (gate) await gate;
  if (failWrites) throw failWrites;
}

export function makeQuiz(overrides: Partial<Quiz> = {}): Quiz {
  const id = overrides.id ?? `quiz-${nextId++}`;
  return {
    id,
    title: 'Sample quiz',
    description: null,
    questions: [
      { id: `${id}-q1`, question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correctAnswer: 1, explanation: 'One and one is two.' },
      { id: `${id}-q2`, question: 'What is 2 + 2?', options: ['3', '4', '5', '6'], correctAnswer: 1 },
      { id: `${id}-q3`, question: 'What is 3 + 3?', options: ['6', '7', '8', '9'], correctAnswer: 0 },
    ],
    tags: [],
    category: null,
    difficulty: null,
    sourceType: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
    stats: { attempts: 0, bestScore: null, lastAttempt: null },
    pending: false,
    conflictId: null,
    ...overrides,
  };
}

export const calls = {
  create: [] as NewQuizInput[],
  update: [] as Array<{ id: string; patch: QuizPatch }>,
  remove: [] as string[],
  recordAttempt: [] as QuizAttemptInput[],
  requestSync: 0,
};

/** Test controls. */
export const fake = {
  reset(): void {
    quizzes = new Map();
    drafts = new Map();
    resume = [];
    online = true;
    loaded = true;
    draftsReady = true;
    nextId = 1;
    gate = null;
    failWrites = null;
    calls.create = [];
    calls.update = [];
    calls.remove = [];
    calls.recordAttempt = [];
    calls.requestSync = 0;
    emit();
  },
  seed(quiz: Partial<Quiz> = {}): Quiz {
    const made = makeQuiz(quiz);
    quizzes.set(made.id, made);
    emit();
    return made;
  },
  /** What background sync does: change a stored quiz without going through `sync.quizzes.update`. */
  remoteChange(id: string, change: (quiz: Quiz) => Quiz): void {
    const current = quizzes.get(id);
    if (!current) return;
    quizzes.set(id, change(current));
    emit();
  },
  remoteRemove(id: string): void {
    quizzes.delete(id);
    emit();
  },
  quiz(id: string): Quiz | undefined {
    return quizzes.get(id);
  },
  allQuizzes(): Quiz[] {
    return [...quizzes.values()];
  },
  draft<T>(key: string): T | undefined {
    return drafts.get(key)?.value as T | undefined;
  },
  setDraft(key: string, value: unknown): void {
    drafts.set(key, { value });
    emit();
  },
  setOnline(value: boolean): void {
    online = value;
    emit();
  },
  setLoaded(value: boolean): void {
    loaded = value;
    emit();
  },
  setDraftsReady(value: boolean): void {
    draftsReady = value;
    emit();
  },
  resumeItems(): ResumeItem[] {
    return resume;
  },
  /** Hold every write open until the returned function is called. */
  holdWrites(): () => void {
    let release: () => void = () => {};
    gate = new Promise<void>((resolve) => {
      release = () => {
        gate = null;
        resolve();
      };
    });
    return release;
  },
  failWrites(error: Error | null): void {
    failWrites = error;
  },
};

export const sync = {
  start: async () => {},
  stop: async () => {},
  requestSync: () => {
    calls.requestSync += 1;
  },
  quizzes: {
    async create(input: NewQuizInput): Promise<Quiz> {
      calls.create.push(input);
      await write();
      const id = `quiz-${nextId++}`;
      const quiz: Quiz = {
        id,
        title: input.title,
        description: input.description ?? null,
        questions: input.questions.map((question, index) => ({ ...question, id: question.id ?? `${id}-q${index + 1}` })),
        tags: input.tags ?? [],
        category: input.category ?? null,
        difficulty: input.difficulty ?? null,
        sourceType: 'manual',
        createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, nextId)).toISOString(),
        stats: { attempts: 0, bestScore: null, lastAttempt: null },
        pending: true,
        conflictId: null,
      };
      quizzes.set(id, quiz);
      emit();
      return quiz;
    },
    async update(id: string, patch: QuizPatch): Promise<void> {
      calls.update.push({ id, patch });
      await write();
      const current = quizzes.get(id);
      if (!current) throw new Error(`No quiz ${id}`);
      quizzes.set(id, { ...current, ...patch, pending: true });
      emit();
    },
    async remove(id: string): Promise<void> {
      calls.remove.push(id);
      await write();
      quizzes.delete(id);
      emit();
    },
    async get(id: string): Promise<Quiz | null> {
      return quizzes.get(id) ?? null;
    },
    async recordAttempt(input: QuizAttemptInput): Promise<void> {
      calls.recordAttempt.push(input);
      await write();
      const current = quizzes.get(input.quizId);
      if (!current) return;
      quizzes.set(input.quizId, {
        ...current,
        stats: {
          attempts: current.stats.attempts + 1,
          bestScore: Math.max(current.stats.bestScore ?? 0, input.score),
          lastAttempt: input.endTime,
        },
      });
      emit();
    },
  },
  drafts: {
    async get<T>(key: string): Promise<T | undefined> {
      return drafts.get(key)?.value as T | undefined;
    },
    async set<T>(key: string, value: T): Promise<void> {
      drafts.set(key, { value });
      emit();
    },
    async remove(key: string): Promise<void> {
      if (drafts.delete(key)) emit();
    },
  },
};

export function useQuizzes(): Live<Quiz[]> {
  const current = useVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ({ data: loaded ? [...quizzes.values()] : [], loading: !loaded }), [current]);
}

export function useQuiz(id: string | undefined): Live<Quiz | null> {
  useVersion();
  const quiz = loaded && id ? (quizzes.get(id) ?? null) : null;
  const loading = !loaded;
  return useMemo(() => ({ data: quiz, loading }), [quiz, loading]);
}

export function useDraft<T>(key: string, initial: T): { value: T; setValue: (next: T | ((previous: T) => T)) => void; clear: () => void; ready: boolean } {
  useVersion();
  const stored = drafts.get(key);
  const ready = draftsReady;
  const value = ready && stored ? (stored.value as T) : initial;
  const setValue = useCallback(
    (next: T | ((previous: T) => T)) => {
      if (!draftsReady) return;
      const previous = drafts.has(key) ? (drafts.get(key)?.value as T) : initial;
      drafts.set(key, { value: typeof next === 'function' ? (next as (previous: T) => T)(previous) : next });
      emit();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const clear = useCallback(() => {
    if (drafts.delete(key)) emit();
  }, [key]);
  return useMemo(() => ({ value, setValue, clear, ready }), [value, setValue, clear, ready]);
}

export function useOnline(): boolean {
  useVersion();
  return online;
}

const NO_CONFLICTS: SyncConflict[] = [];
export function useConflicts(): SyncConflict[] {
  return NO_CONFLICTS;
}

export function useSyncStatus(): SyncStatus {
  useVersion();
  return { state: 'saved', online, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null };
}

export function useResumeItems(): ResumeItem[] {
  useVersion();
  return resume;
}

export function setResumeItem(item: ResumeItem): void {
  resume = [item, ...resume.filter((existing) => !(existing.kind === item.kind && existing.id === item.id))];
  emit();
}

export function clearResumeItem(kind: ResumeItem['kind'], id: string): void {
  const next = resume.filter((existing) => !(existing.kind === kind && existing.id === id));
  if (next.length === resume.length) return;
  resume = next;
  emit();
}
