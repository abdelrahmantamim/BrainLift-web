import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { undoHistory, type UndoHistory } from '@/hooks/useUndoableState';
import type { QuizPatch } from '@/sync/contract';
import {
  CommitQueue,
  MAX_OPTIONS,
  MIN_OPTIONS,
  addOption,
  addQuestion,
  applyPatch,
  applyText,
  blankQuestion,
  diffDoc,
  docEqual,
  editSnapshot,
  isEmptyPatch,
  isQuestionValid,
  merge3,
  moveQuestion,
  moveQuestionTo,
  normalizeTags,
  parseTags,
  questionIssues,
  readText,
  removeOption,
  removeQuestion,
  restoreEditor,
  seededRandom,
  setCategory,
  setCorrectAnswer,
  setDescription,
  setDifficulty,
  setExplanation,
  setOptionText,
  setQuestionText,
  setTags,
  setTitle,
  shuffleQuestions,
  startBlocker,
  targetKey,
  toEditorDoc,
  toQuizQuestion,
  viewSnapshot,
  type EditorDoc,
  type EditorDraft,
  type EditorQuestion,
  type Rebase,
  type Snapshot,
} from './quizEditor';

const q = (id: string, text = `Question ${id}`, options = ['a', 'b', 'c', 'd'], correctAnswer = 0, explanation = ''): EditorQuestion => ({
  id,
  question: text,
  options,
  correctAnswer,
  explanation,
});

const doc = (overrides: Partial<EditorDoc> = {}): EditorDoc => ({
  title: 'Biology',
  description: '',
  difficulty: 'medium',
  category: 'science',
  tags: ['cells'],
  questions: [q('q1'), q('q2'), q('q3')],
  ...overrides,
});

const ids = (d: EditorDoc) => d.questions.map((question) => question.id);

/** Let every promise continuation that is ready run. */
const settle = async () => {
  for (let i = 0; i < 25; i += 1) await Promise.resolve();
};

describe('conversions', () => {
  it('reads a stored quiz into an editor document, normalising missing values', () => {
    const result = toEditorDoc({
      title: 'T',
      description: null,
      difficulty: null,
      category: null,
      tags: ['x'],
      questions: [{ id: 'a', question: 'Q', options: ['1', '2'], correctAnswer: 1 }],
    });
    expect(result).toEqual({
      title: 'T',
      description: '',
      difficulty: null,
      category: null,
      tags: ['x'],
      questions: [{ id: 'a', question: 'Q', options: ['1', '2'], correctAnswer: 1, explanation: '' }],
    });
  });

  it('writes a question back without an empty explanation', () => {
    expect(toQuizQuestion(q('a', 'Q', ['1', '2'], 1))).toEqual({ id: 'a', question: 'Q', options: ['1', '2'], correctAnswer: 1 });
    expect(toQuizQuestion(q('a', 'Q', ['1', '2'], 1, 'because'))).toHaveProperty('explanation', 'because');
  });
});

describe('operations', () => {
  it('return the same object when nothing changes', () => {
    const d = doc();
    expect(setTitle(d, 'Biology')).toBe(d);
    expect(setDescription(d, '')).toBe(d);
    expect(setDifficulty(d, 'medium')).toBe(d);
    expect(setCategory(d, 'science')).toBe(d);
    expect(setTags(d, ['cells'])).toBe(d);
    expect(setQuestionText(d, 'q1', 'Question q1')).toBe(d);
    expect(setQuestionText(d, 'missing', 'x')).toBe(d);
    expect(setOptionText(d, 'q1', 0, 'a')).toBe(d);
    expect(setOptionText(d, 'q1', 9, 'x')).toBe(d);
    expect(setCorrectAnswer(d, 'q1', 0)).toBe(d);
    expect(setCorrectAnswer(d, 'q1', 9)).toBe(d);
    expect(removeQuestion(d, 'missing')).toBe(d);
    expect(moveQuestion(d, 'q1', -1)).toBe(d);
    expect(moveQuestion(d, 'q3', 1)).toBe(d);
    expect(moveQuestion(d, 'missing', 1)).toBe(d);
    expect(addQuestion(d, 'q1')).toBe(d);
  });

  it('edits metadata', () => {
    const d = doc();
    expect(setTitle(d, 'Chemistry').title).toBe('Chemistry');
    expect(setDescription(d, 'About cells').description).toBe('About cells');
    expect(setDifficulty(d, null).difficulty).toBeNull();
    expect(setCategory(d, '').category).toBeNull();
    expect(setCategory(d, 'astronomy').category).toBe('astronomy');
    expect(setTags(d, [' cells ', 'Cells', 'organic  chemistry', '']).tags).toEqual(['cells', 'organic chemistry']);
  });

  it('adds a blank question with a given id at the end', () => {
    const next = addQuestion(doc(), 'new');
    expect(ids(next)).toEqual(['q1', 'q2', 'q3', 'new']);
    expect(next.questions[3]).toEqual(blankQuestion('new'));
    expect(next.questions[3].options).toHaveLength(4);
  });

  it('edits question text, options, the correct answer and the explanation', () => {
    let d = doc();
    d = setQuestionText(d, 'q2', 'What is a cell?');
    d = setOptionText(d, 'q2', 1, 'The unit of life');
    d = setCorrectAnswer(d, 'q2', 1);
    d = setExplanation(d, 'q2', 'Cells are the basic unit.');
    expect(d.questions[1]).toEqual(q('q2', 'What is a cell?', ['a', 'The unit of life', 'c', 'd'], 1, 'Cells are the basic unit.'));
    expect(d.questions[0]).toEqual(q('q1'));
  });

  it('keeps between 2 and 6 options', () => {
    let d = doc({ questions: [q('q1', 'Q', ['a', 'b'])] });
    expect(removeOption(d, 'q1', 0)).toBe(d);
    for (let i = 0; i < 10; i += 1) d = addOption(d, 'q1');
    expect(d.questions[0].options).toHaveLength(MAX_OPTIONS);
    expect(addOption(d, 'q1')).toBe(d);
    for (let i = 0; i < 10; i += 1) d = removeOption(d, 'q1', 0);
    expect(d.questions[0].options).toHaveLength(MIN_OPTIONS);
  });

  it('keeps the correct answer on its option when another option is removed', () => {
    const d = doc({ questions: [q('q1', 'Q', ['a', 'b', 'c', 'd'], 2)] });
    expect(removeOption(d, 'q1', 0).questions[0]).toMatchObject({ options: ['b', 'c', 'd'], correctAnswer: 1 });
    expect(removeOption(d, 'q1', 3).questions[0]).toMatchObject({ options: ['a', 'b', 'c'], correctAnswer: 2 });
    // Removing the marked option itself keeps the index in range.
    expect(removeOption(d, 'q1', 2).questions[0]).toMatchObject({ options: ['a', 'b', 'd'], correctAnswer: 2 });
    const lastMarked = doc({ questions: [q('q1', 'Q', ['a', 'b', 'c'], 2)] });
    expect(removeOption(lastMarked, 'q1', 2).questions[0]).toMatchObject({ options: ['a', 'b'], correctAnswer: 1 });
  });

  it('removes and moves questions', () => {
    const d = doc();
    expect(ids(removeQuestion(d, 'q2'))).toEqual(['q1', 'q3']);
    expect(ids(moveQuestion(d, 'q1', 1))).toEqual(['q2', 'q1', 'q3']);
    expect(ids(moveQuestion(d, 'q3', -1))).toEqual(['q1', 'q3', 'q2']);
    expect(ids(moveQuestionTo(d, 'q1', 2))).toEqual(['q2', 'q3', 'q1']);
    expect(moveQuestionTo(d, 'q1', 5)).toBe(d);
  });

  it('shuffle keeps every question and always changes the order', () => {
    const d = doc({ questions: Array.from({ length: 8 }, (_, i) => q(`q${i}`)) });
    for (let seed = 0; seed < 200; seed += 1) {
      const shuffled = shuffleQuestions(d, seededRandom(seed));
      expect([...ids(shuffled)].sort()).toEqual([...ids(d)].sort());
      expect(ids(shuffled)).not.toEqual(ids(d));
    }
    const two = doc({ questions: [q('a'), q('b')] });
    expect(ids(shuffleQuestions(two, () => 0.99))).toEqual(['b', 'a']);
    const one = doc({ questions: [q('a')] });
    expect(shuffleQuestions(one)).toBe(one);
  });

  it('a seeded shuffle gives the same order every time it is run', () => {
    const d = doc({ questions: Array.from({ length: 6 }, (_, i) => q(`q${i}`)) });
    expect(ids(shuffleQuestions(d, seededRandom(42)))).toEqual(ids(shuffleQuestions(d, seededRandom(42))));
  });
});

describe('tags', () => {
  it('parses several and multi-word tags', () => {
    expect(parseTags('physics, organic chemistry ,  exam prep,,')).toEqual(['physics', 'organic chemistry', 'exam prep']);
    expect(parseTags('one tag with spaces')).toEqual(['one tag with spaces']);
    expect(parseTags('  ')).toEqual([]);
  });

  it('drops duplicates regardless of case', () => {
    expect(normalizeTags(['Math', 'math', 'MATH', 'algebra'])).toEqual(['Math', 'algebra']);
  });
});

describe('typing targets', () => {
  it('reads and applies text by target', () => {
    const d = doc();
    const targets = [
      { field: 'title' } as const,
      { field: 'description' } as const,
      { field: 'question', id: 'q2' } as const,
      { field: 'explanation', id: 'q2' } as const,
      { field: 'option', id: 'q2', index: 3 } as const,
    ];
    const keys = new Set(targets.map(targetKey));
    expect(keys.size).toBe(targets.length);
    for (const target of targets) {
      const next = applyText(d, { target, value: 'typed' });
      expect(readText(next, target)).toBe('typed');
      expect(next).not.toBe(d);
    }
    // Text for a question that no longer exists changes nothing.
    expect(applyText(d, { target: { field: 'question', id: 'gone' }, value: 'x' })).toBe(d);
  });
});

describe('validation', () => {
  it('accepts a complete question', () => {
    expect(questionIssues(q('a'))).toEqual([]);
    expect(isQuestionValid(q('a'))).toBe(true);
  });

  it('flags what is missing', () => {
    expect(questionIssues(q('a', '   '))).toEqual(['The question text is empty.']);
    expect(questionIssues(q('a', 'Q', ['a', '', 'c', ' ']))).toEqual(['2 options are empty.']);
    expect(questionIssues(q('a', 'Q', ['a']))).toContain('Add at least 2 options.');
    expect(questionIssues(q('a', 'Q', ['a', 'b'], 5))).toEqual(['Mark the correct answer.']);
    expect(questionIssues(blankQuestion('a')).length).toBeGreaterThan(1);
  });

  it('blocks starting — and only starting — a quiz with an invalid question', () => {
    expect(startBlocker(doc())).toBeNull();
    expect(startBlocker(doc({ questions: [] }))).toMatch(/no questions/i);
    expect(startBlocker(doc({ questions: [q('a'), q('b', 'Q', ['x', ''])] }))).toMatch(/Question 2 is incomplete/);
    expect(startBlocker(doc({ questions: [q('a', ''), q('b', '')] }))).toMatch(/Questions 1, 2 are incomplete/);
  });
});

describe('diffDoc', () => {
  it('is empty for equal documents', () => {
    expect(diffDoc(doc(), doc())).toEqual({});
    expect(isEmptyPatch(diffDoc(doc(), doc()))).toBe(true);
  });

  it('contains only the top-level fields that changed', () => {
    const base = doc();
    expect(diffDoc(base, setTitle(base, 'New'))).toEqual({ title: 'New' });
    expect(diffDoc(base, setDescription(base, 'D'))).toEqual({ description: 'D' });
    expect(diffDoc(setDescription(base, 'D'), base)).toEqual({ description: null });
    expect(diffDoc(base, setDifficulty(base, null))).toEqual({ difficulty: null });
    expect(diffDoc(base, setCategory(base, ''))).toEqual({ category: null });
    expect(diffDoc(base, setTags(base, ['a', 'b']))).toEqual({ tags: ['a', 'b'] });
  });

  it('sends questions as the complete new array, with stable ids', () => {
    const base = doc();
    const patch = diffDoc(base, moveQuestion(setQuestionText(base, 'q2', 'Edited'), 'q3', -1));
    expect(Object.keys(patch)).toEqual(['questions']);
    expect(patch.questions?.map((question) => question.id)).toEqual(['q1', 'q3', 'q2']);
    expect(patch.questions?.[2].question).toBe('Edited');
  });

  it('applying the diff to the committed document gives the next document', () => {
    const base = doc();
    const next = removeQuestion(setTags(setTitle(base, 'X'), ['t']), 'q1');
    expect(applyPatch(base, diffDoc(base, next))).toEqual(next);
  });
});

// ───────────────────────────── arbitraries ─────────────────────────────

const text = fc.string({ maxLength: 12 });

const questionArb = (id: string): fc.Arbitrary<EditorQuestion> =>
  fc.record({
    id: fc.constant(id),
    question: text,
    options: fc.array(text, { minLength: 2, maxLength: 6 }),
    correctAnswer: fc.integer({ min: 0, max: 1 }),
    explanation: text,
  });

const docArb: fc.Arbitrary<EditorDoc> = fc
  .uniqueArray(fc.integer({ min: 0, max: 40 }), { maxLength: 6 })
  .chain((numbers) =>
    fc.record({
      title: text,
      description: text,
      difficulty: fc.constantFrom<EditorDoc['difficulty']>('easy', 'medium', 'hard', null),
      category: fc.constantFrom<string | null>('science', 'math', 'custom', null),
      tags: fc.uniqueArray(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { maxLength: 4 }),
      questions: fc.tuple(...numbers.map((n) => questionArb(`base-${n}`))) as fc.Arbitrary<EditorQuestion[]>,
    }),
  );

type Command =
  | { kind: 'add' }
  | { kind: 'title'; value: string }
  | { kind: 'tags'; value: string[] }
  | { kind: 'difficulty'; value: EditorDoc['difficulty'] }
  | { kind: 'question'; at: number; value: string }
  | { kind: 'option'; at: number; option: number; value: string }
  | { kind: 'correct'; at: number; option: number }
  | { kind: 'addOption'; at: number }
  | { kind: 'removeOption'; at: number; option: number }
  | { kind: 'remove'; at: number }
  | { kind: 'move'; at: number; delta: number }
  | { kind: 'shuffle'; seed: number }
  | { kind: 'undo' }
  | { kind: 'redo' }
  | { kind: 'resolve' }
  | { kind: 'fail' };

const index = fc.integer({ min: 0, max: 7 });
const editCommand: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Command>({ kind: 'add' }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('title' as const), value: text }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('tags' as const), value: fc.uniqueArray(fc.constantFrom('a', 'b', 'c'), { maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('difficulty' as const), value: fc.constantFrom<EditorDoc['difficulty']>('easy', 'hard', null) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('question' as const), at: index, value: text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('option' as const), at: index, option: fc.integer({ min: 0, max: 5 }), value: text }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('correct' as const), at: index, option: fc.integer({ min: 0, max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('addOption' as const), at: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('removeOption' as const), at: index, option: fc.integer({ min: 0, max: 5 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('remove' as const), at: index }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('move' as const), at: index, delta: fc.constantFrom(-1, 1) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('shuffle' as const), seed: fc.integer({ min: 0, max: 1_000_000 }) }) },
  { weight: 5, arbitrary: fc.constant<Command>({ kind: 'undo' }) },
  { weight: 3, arbitrary: fc.constant<Command>({ kind: 'redo' }) },
);
const timingCommand: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Command>({ kind: 'resolve' }) },
  { weight: 1, arbitrary: fc.constant<Command>({ kind: 'fail' }) },
);
const commandsArb = fc.array(fc.oneof({ weight: 3, arbitrary: editCommand }, { weight: 2, arbitrary: timingCommand }), { maxLength: 60 });

/** The operation a command stands for, exactly as the editor's handlers build it. */
function operationFor(command: Command, nextId: () => string): ((current: EditorDoc) => EditorDoc) | null {
  const idAt = (current: EditorDoc, at: number) => current.questions[at % Math.max(current.questions.length, 1)]?.id ?? 'none';
  switch (command.kind) {
    case 'add': {
      const id = nextId();
      return (current) => addQuestion(current, id);
    }
    case 'title':
      return (current) => setTitle(current, command.value);
    case 'tags':
      return (current) => setTags(current, command.value);
    case 'difficulty':
      return (current) => setDifficulty(current, command.value);
    case 'question':
      return (current) => setQuestionText(current, idAt(current, command.at), command.value);
    case 'option':
      return (current) => setOptionText(current, idAt(current, command.at), command.option, command.value);
    case 'correct':
      return (current) => setCorrectAnswer(current, idAt(current, command.at), command.option);
    case 'addOption':
      return (current) => addOption(current, idAt(current, command.at));
    case 'removeOption':
      return (current) => removeOption(current, idAt(current, command.at), command.option);
    case 'remove':
      return (current) => removeQuestion(current, idAt(current, command.at));
    case 'move':
      return (current) => moveQuestion(current, idAt(current, command.at), command.delta);
    case 'shuffle':
      return (current) => shuffleQuestions(current, seededRandom(command.seed));
    default:
      return null;
  }
}

/** A stand-in for the store whose commits settle only when the test says so. */
function controlledStore(start: EditorDoc) {
  let stored = start;
  let inFlight: { patch: QuizPatch; resolve: () => void; reject: (error: Error) => void } | null = null;
  let maxConcurrent = 0;
  const trace: EditorDoc[] = [];
  const patches: QuizPatch[] = [];
  return {
    get stored() {
      return stored;
    },
    set stored(next: EditorDoc) {
      stored = next;
    },
    get busy() {
      return inFlight !== null;
    },
    get maxConcurrent() {
      return maxConcurrent;
    },
    trace,
    patches,
    commit(patch: QuizPatch): Promise<void> {
      maxConcurrent = Math.max(maxConcurrent, inFlight ? 2 : 1);
      return new Promise<void>((resolve, reject) => {
        inFlight = { patch, resolve, reject };
      });
    },
    resolve() {
      if (!inFlight) return;
      const { patch, resolve } = inFlight;
      inFlight = null;
      stored = applyPatch(stored, patch);
      trace.push(stored);
      patches.push(patch);
      resolve();
    },
    fail() {
      if (!inFlight) return;
      const { reject } = inFlight;
      inFlight = null;
      reject(new Error('storage unavailable'));
    },
  };
}

async function drain(queue: CommitQueue, store: ReturnType<typeof controlledStore>) {
  for (let guard = 0; guard < 10_000; guard += 1) {
    await settle();
    if (store.busy) store.resolve();
    else if (queue.status === 'error') queue.retryNow();
    else if (queue.status === 'saved') return;
  }
  throw new Error('queue did not drain');
}

describe('editor + commit queue (property)', () => {
  it('commits every state in order whatever the timing, and undoing everything restores the starting quiz exactly', async () => {
    await fc.assert(
      fc.asyncProperty(docArb, commandsArb, async (start, commands) => {
        const store = controlledStore(start);
        const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch), retryDelayMs: () => 3_600_000 });
        let history: UndoHistory<Snapshot> = undoHistory.create({ doc: start, epoch: 0 });
        const shown: EditorDoc[] = [];
        let counter = 0;
        const nextId = () => `new-${(counter += 1)}`;
        const show = () => {
          const current = viewSnapshot(history.present, []);
          if (shown.length === 0 ? !docEqual(current, start) : !docEqual(current, shown[shown.length - 1])) shown.push(current);
          queue.enqueue(current);
        };

        for (const command of commands) {
          if (command.kind === 'resolve') {
            store.resolve();
            await settle();
            continue;
          }
          if (command.kind === 'fail') {
            store.fail();
            await settle();
            continue;
          }
          if (command.kind === 'undo') history = undoHistory.undo(history);
          else if (command.kind === 'redo') history = undoHistory.redo(history);
          else {
            const operation = operationFor(command, nextId);
            if (operation) history = undoHistory.set(history, editSnapshot(history.present, [], operation));
          }
          show();
        }

        await drain(queue, store);
        const final = viewSnapshot(history.present, []);
        // The store ends up exactly as the editor shows it.
        expect(store.stored).toEqual(final);
        expect(queue.committed).toEqual(final);
        // One commit at a time, and the store went through exactly the states
        // the editor showed, in the order it showed them: none dropped, none reordered.
        expect(store.maxConcurrent).toBeLessThanOrEqual(1);
        expect(store.trace).toEqual(shown);
        for (const patch of store.patches) expect(isEmptyPatch(patch)).toBe(false);

        // Undo all the way back.
        while (history.past.length > 0) {
          history = undoHistory.undo(history);
          show();
        }
        await drain(queue, store);
        expect(viewSnapshot(history.present, [])).toEqual(start);
        expect(store.stored).toEqual(start);
        expect(store.stored.questions.map((question) => question.id)).toEqual(start.questions.map((question) => question.id));

        // And redo all the way forward again: the store follows there too.
        while (history.future.length > 0) {
          history = undoHistory.redo(history);
          show();
        }
        await drain(queue, store);
        expect(store.stored).toEqual(viewSnapshot(history.present, []));
        expect(store.trace).toEqual(shown);
        queue.stopTimers();
      }),
      { numRuns: 300 },
    );
  });

  it('a question removed and brought back by undo keeps its original id and content', async () => {
    const start = doc();
    const store = controlledStore(start);
    const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch) });
    let history = undoHistory.create<Snapshot>({ doc: start, epoch: 0 });
    history = undoHistory.set(history, editSnapshot(history.present, [], (current) => removeQuestion(current, 'q2')));
    queue.enqueue(history.present.doc);
    history = undoHistory.undo(history);
    queue.enqueue(history.present.doc);
    await drain(queue, store);
    expect(store.patches).toHaveLength(2);
    expect(store.patches[0].questions?.map((question) => question.id)).toEqual(['q1', 'q3']);
    expect(store.patches[1].questions).toEqual(start.questions.map(toQuizQuestion));
  });
});

describe('CommitQueue', () => {
  it('diffs each state against the one committed just before it, not against the first', async () => {
    const start = doc();
    const store = controlledStore(start);
    const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch) });
    const a = setTitle(start, 'A');
    const b = setTags(a, ['x']);
    const c = setTitle(b, 'C');
    queue.enqueue(a);
    queue.enqueue(b);
    queue.enqueue(c);
    expect(queue.status).toBe('saving');
    await drain(queue, store);
    expect(store.patches).toEqual([{ title: 'A' }, { tags: ['x'] }, { title: 'C' }]);
    expect(queue.status).toBe('saved');
  });

  it('does not queue a state equal to the last one queued', async () => {
    const start = doc();
    const commit = vi.fn().mockResolvedValue(undefined);
    const queue = new CommitQueue({ committed: start, commit });
    queue.enqueue(doc());
    queue.enqueue(setTitle(start, 'A'));
    queue.enqueue(setTitle(start, 'A'));
    await queue.whenIdle();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('a state that returns to the committed one issues no patch', async () => {
    const start = doc();
    const store = controlledStore(start);
    const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch) });
    queue.enqueue(setTitle(start, 'A'));
    queue.enqueue(start);
    await drain(queue, store);
    expect(store.patches).toEqual([{ title: 'A' }, { title: 'Biology' }]);
  });

  it('keeps a failed commit at the head and retries it before anything behind it', async () => {
    vi.useFakeTimers();
    try {
      const start = doc();
      const calls: QuizPatch[] = [];
      let failures = 2;
      const queue = new CommitQueue({
        committed: start,
        commit: async (patch) => {
          calls.push(patch);
          if (failures > 0) {
            failures -= 1;
            throw new Error('quota');
          }
        },
        retryDelayMs: () => 100,
      });
      const statuses: string[] = [];
      queue.listen({ onStatus: (status) => statuses.push(status) });
      queue.enqueue(setTitle(start, 'A'));
      await vi.advanceTimersByTimeAsync(0);
      expect(queue.status).toBe('error');
      // Arrives while the first is failing: it must wait its turn.
      queue.enqueue(setTags(setTitle(start, 'A'), ['later']));
      await vi.advanceTimersByTimeAsync(500);
      expect(queue.status).toBe('saved');
      expect(calls).toEqual([{ title: 'A' }, { title: 'A' }, { title: 'A' }, { tags: ['later'] }]);
      expect(statuses).toContain('error');
      expect(statuses[statuses.length - 1]).toBe('saved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('whenIdle resolves once everything queued has been committed', async () => {
    const start = doc();
    const store = controlledStore(start);
    const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch) });
    queue.enqueue(setTitle(start, 'A'));
    let idle = false;
    void queue.whenIdle().then(() => {
      idle = true;
    });
    await settle();
    expect(idle).toBe(false);
    store.resolve();
    await settle();
    expect(idle).toBe(true);
  });

  describe('reconcile', () => {
    it('does nothing when the store holds what this editor committed', async () => {
      const start = doc();
      const store = controlledStore(start);
      const onRebase = vi.fn();
      const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch), read: async () => store.stored });
      queue.listen({ onRebase });
      queue.enqueue(setTitle(start, 'A'));
      queue.reconcile();
      await drain(queue, store);
      expect(onRebase).not.toHaveBeenCalled();
      expect(queue.committed.title).toBe('A');
    });

    it('reports a change made elsewhere and rebases the states still waiting', async () => {
      const start = doc();
      const store = controlledStore(start);
      const rebases: Rebase[] = [];
      const queue = new CommitQueue({ committed: start, commit: (patch) => store.commit(patch), read: async () => store.stored });
      queue.listen({ onRebase: (rebase) => rebases.push(rebase) });

      // Another device renames the quiz and adds a question…
      store.stored = addQuestion(setTitle(start, 'Renamed elsewhere'), 'remote-1');
      queue.reconcile();
      // …while this editor, not knowing yet, edits a question.
      const mine = setQuestionText(start, 'q1', 'Edited here');
      queue.enqueue(mine);
      await drain(queue, store);

      expect(rebases).toHaveLength(1);
      expect(rebases[0].base).toEqual(start);
      expect(store.stored.title).toBe('Renamed elsewhere');
      expect(ids(store.stored)).toEqual(['q1', 'q2', 'q3', 'remote-1']);
      expect(store.stored.questions[0].question).toBe('Edited here');
      // The editor's own view, seen through the rebase, is what was stored.
      expect(viewSnapshot({ doc: mine, epoch: 0 }, rebases)).toEqual(store.stored);
    });

    it('reports a quiz that no longer exists', async () => {
      const start = doc();
      const onMissing = vi.fn();
      const queue = new CommitQueue({ committed: start, commit: async () => {}, read: async () => null });
      queue.listen({ onMissing });
      queue.reconcile();
      await queue.whenIdle();
      expect(onMissing).toHaveBeenCalledTimes(1);
    });

    it('writes nothing to a quiz that was deleted elsewhere, and does not retry forever', async () => {
      const start = doc();
      const commit = vi.fn(async () => {
        throw new Error('That quiz no longer exists');
      });
      const onMissing = vi.fn();
      const queue = new CommitQueue({ committed: start, commit, read: async () => null });
      queue.listen({ onMissing });
      queue.enqueue(setTitle(start, 'Typed just as it was deleted'));
      queue.enqueue(addQuestion(setTitle(start, 'Typed just as it was deleted'), 'new'));
      await queue.whenIdle();
      expect(commit).not.toHaveBeenCalled();
      expect(onMissing).toHaveBeenCalled();
      expect(queue.status).toBe('saved');
    });
  });
});

describe('merge3', () => {
  it('takes remote changes for fields untouched here and keeps local changes', () => {
    const base = doc();
    const remote = setCategory(setTitle(base, 'Remote title'), 'history');
    const mine = setDescription(base, 'My description');
    expect(merge3(base, remote, mine)).toEqual({ ...base, title: 'Remote title', category: 'history', description: 'My description' });
  });

  it('keeps the local value when both changed the same field', () => {
    const base = doc();
    expect(merge3(base, setTitle(base, 'Theirs'), setTitle(base, 'Mine')).title).toBe('Mine');
  });

  it('combines tag additions and removals from both sides', () => {
    const base = doc({ tags: ['a', 'b', 'c'] });
    const remote = doc({ tags: ['a', 'c', 'remote'] });
    const mine = doc({ tags: ['a', 'b', 'c', 'mine'] });
    expect(merge3(base, remote, mine).tags).toEqual(['a', 'c', 'mine', 'remote']);
  });

  it('merges questions per id', () => {
    const base = doc();
    const remote = addQuestion(setQuestionText(removeQuestion(base, 'q3'), 'q1', 'Remote edit'), 'r1');
    const mine = addQuestion(setQuestionText(base, 'q2', 'My edit'), 'm1');
    const merged = merge3(base, remote, mine);
    expect(ids(merged)).toEqual(['q1', 'q2', 'm1', 'r1']);
    expect(merged.questions[0].question).toBe('Remote edit');
    expect(merged.questions[1].question).toBe('My edit');
  });

  it('keeps a question removed elsewhere when it was edited here', () => {
    const base = doc();
    const merged = merge3(base, removeQuestion(base, 'q2'), setQuestionText(base, 'q2', 'Still typing this'));
    expect(ids(merged)).toEqual(['q1', 'q2', 'q3']);
    expect(merged.questions[1].question).toBe('Still typing this');
  });

  it('uses the remote order when only the other side reordered, and the local order when this side did', () => {
    const base = doc();
    const reordered = moveQuestion(base, 'q3', -1);
    expect(ids(merge3(base, reordered, addQuestion(base, 'm1')))).toEqual(['q1', 'q3', 'm1', 'q2']);
    expect(ids(merge3(base, addQuestion(base, 'r1'), reordered))).toEqual(['q1', 'q3', 'r1', 'q2']);
  });

  it('merge3(base, remote, base) is remote, and merge3(base, base, mine) is mine', () => {
    fc.assert(
      fc.property(docArb, docArb, (base, other) => {
        expect(merge3(base, other, base)).toEqual(other);
        expect(merge3(base, base, other)).toEqual(other);
      }),
      { numRuns: 300 },
    );
  });

  it('never loses a question this side added or edited, and never duplicates an id', () => {
    fc.assert(
      fc.property(docArb, docArb, fc.array(editCommand, { maxLength: 8 }), (base, remote, commands) => {
        let counter = 0;
        let mine = base;
        for (const command of commands) {
          const operation = operationFor(command, () => `mine-${(counter += 1)}`);
          if (operation) mine = operation(mine);
        }
        const merged = merge3(base, remote, mine);
        const mergedIds = ids(merged);
        expect(new Set(mergedIds).size).toBe(mergedIds.length);
        const baseById = new Map(base.questions.map((question) => [question.id, question]));
        for (const question of mine.questions) {
          const original = baseById.get(question.id);
          const changedHere = !original || JSON.stringify(original) !== JSON.stringify(question);
          if (changedHere) expect(merged.questions.find((candidate) => candidate.id === question.id)).toEqual(question);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('editor with remote changes (property)', () => {
  const remoteCommand = fc.oneof(
    // `notify: false` is a change the editor has not been told about yet; the
    // queue has to notice it by itself before its next write.
    fc.record({ kind: fc.constant('remoteTitle' as const), value: text, notify: fc.boolean() }),
    fc.record({ kind: fc.constant('remoteAdd' as const), notify: fc.boolean() }),
    fc.record({ kind: fc.constant('remoteCategory' as const), value: fc.constantFrom('a', 'b', 'c'), notify: fc.boolean() }),
  );
  // Local commands never touch the title or the category, so those must end
  // up exactly as the other device left them.
  const localCommand = editCommand.filter((command) => command.kind !== 'title');
  const mixed = fc.array(
    fc.oneof(
      { weight: 5, arbitrary: localCommand.map((command) => ({ local: command }) as const) },
      { weight: 2, arbitrary: remoteCommand.map((command) => ({ remote: command }) as const) },
      { weight: 3, arbitrary: timingCommand.map((command) => ({ local: command }) as const) },
    ),
    { maxLength: 50 },
  );

  it('converges on the merged state and never undoes what the other device did', async () => {
    await fc.assert(
      fc.asyncProperty(docArb, mixed, async (start, steps) => {
        const store = controlledStore(start);
        const rebases: Rebase[] = [];
        const queue = new CommitQueue({
          committed: start,
          commit: (patch) => store.commit(patch),
          read: async () => store.stored,
          retryDelayMs: () => 3_600_000,
        });
        queue.listen({ onRebase: (rebase) => rebases.push(rebase) });
        let history: UndoHistory<Snapshot> = undoHistory.create({ doc: start, epoch: 0 });
        let counter = 0;
        let remoteCounter = 0;
        let lastRemoteTitle: string | null = null;
        let lastRemoteCategory: string | null = null;
        const remoteAdded: string[] = [];
        const removedHere = new Set<string>();

        for (const step of steps) {
          if ('remote' in step) {
            // Background sync only applies between this editor's own writes.
            await drain(queue, store);
            const command = step.remote;
            if (command.kind === 'remoteTitle') {
              store.stored = setTitle(store.stored, command.value);
              lastRemoteTitle = command.value;
            } else if (command.kind === 'remoteCategory') {
              store.stored = setCategory(store.stored, command.value);
              lastRemoteCategory = command.value;
            } else {
              const id = `remote-${(remoteCounter += 1)}`;
              store.stored = addQuestion(store.stored, id, { question: 'From the other device' });
              remoteAdded.push(id);
            }
            if (command.notify) queue.reconcile();
            continue;
          }
          const command = step.local;
          if (command.kind === 'resolve') {
            store.resolve();
            await settle();
            continue;
          }
          if (command.kind === 'fail') {
            store.fail();
            await settle();
            continue;
          }
          const known = [...rebases];
          const before = viewSnapshot(history.present, known);
          if (command.kind === 'undo') history = undoHistory.undo(history);
          else if (command.kind === 'redo') history = undoHistory.redo(history);
          else {
            const operation = operationFor(command, () => `new-${(counter += 1)}`);
            if (operation) history = undoHistory.set(history, editSnapshot(history.present, known, operation));
          }
          const after = viewSnapshot(history.present, known);
          if (command.kind === 'remove') {
            for (const question of before.questions) if (!after.questions.some((candidate) => candidate.id === question.id)) removedHere.add(question.id);
          }
          queue.enqueue(after);
        }

        await drain(queue, store);
        // The notification for the last remote change arrives eventually.
        queue.reconcile();
        await drain(queue, store);
        // Rebases reported while draining change what the editor shows; show it.
        queue.enqueue(viewSnapshot(history.present, rebases));
        await drain(queue, store);

        const final = viewSnapshot(history.present, rebases);
        expect(store.stored).toEqual(final);
        expect(queue.committed).toEqual(final);
        expect(store.maxConcurrent).toBeLessThanOrEqual(1);
        if (lastRemoteTitle !== null) expect(final.title).toBe(lastRemoteTitle);
        if (lastRemoteCategory !== null) expect(final.category).toBe(lastRemoteCategory);
        const finalIds = new Set(ids(final));
        expect(finalIds.size).toBe(final.questions.length);
        for (const id of remoteAdded) if (!removedHere.has(id)) expect(finalIds.has(id)).toBe(true);
        queue.stopTimers();
      }),
      { numRuns: 200 },
    );
  });
});

describe('restoreEditor', () => {
  const draftFor = (history: UndoHistory<Snapshot>, committed: EditorDoc, extra: Partial<EditorDraft> = {}): EditorDraft => ({
    v: 1,
    quizId: 'quiz-1',
    history,
    rebases: [],
    committed,
    pending: null,
    ...extra,
  });

  it('starts from the stored quiz when there is no usable draft', () => {
    const stored = doc();
    for (const draft of [null, undefined, 'junk', { v: 99 }, draftFor(undoHistory.create({ doc: stored, epoch: 0 }), stored, { quizId: 'another' })]) {
      const boot = restoreEditor(stored, draft, 'quiz-1');
      expect(boot.history).toEqual({ past: [], present: { doc: stored, epoch: 0 }, future: [] });
      expect(boot.rebases).toEqual([]);
      expect(boot.pending).toBeNull();
    }
  });

  it('restores the history and the keystrokes that were still pending', () => {
    const start = doc();
    let history = undoHistory.create<Snapshot>({ doc: start, epoch: 0 });
    history = undoHistory.set(history, { doc: setTitle(start, 'A'), epoch: 0 });
    history = undoHistory.set(history, { doc: removeQuestion(setTitle(start, 'A'), 'q1'), epoch: 0 });
    history = undoHistory.undo(history);
    const pending = { target: { field: 'question', id: 'q2' } as const, value: 'half-typed' };
    const boot = restoreEditor(setTitle(start, 'A'), draftFor(history, setTitle(start, 'A'), { pending }), 'quiz-1');
    expect(boot.history).toEqual(history);
    expect(boot.rebases).toEqual([]);
    expect(boot.pending).toEqual(pending);
  });

  it('treats a store that holds one of its own steps as its own (a commit the draft had not recorded yet)', () => {
    const start = doc();
    let history = undoHistory.create<Snapshot>({ doc: start, epoch: 0 });
    history = undoHistory.set(history, { doc: setTitle(start, 'A'), epoch: 0 });
    // The draft still says the store holds `start`, but the commit of "A" landed before the crash.
    const boot = restoreEditor(setTitle(start, 'A'), draftFor(history, start), 'quiz-1');
    expect(boot.rebases).toEqual([]);
    // Undo still goes back to the real starting point.
    expect(viewSnapshot(undoHistory.undo(boot.history).present, boot.rebases)).toEqual(start);
  });

  it('brings in a change made elsewhere while the editor was closed, without losing local steps', () => {
    const start = doc();
    let history = undoHistory.create<Snapshot>({ doc: start, epoch: 0 });
    history = undoHistory.set(history, { doc: setQuestionText(start, 'q1', 'Local edit'), epoch: 0 });
    const stored = addQuestion(setTitle(setQuestionText(start, 'q1', 'Local edit'), 'Renamed elsewhere'), 'remote-1');
    const boot = restoreEditor(stored, draftFor(history, setQuestionText(start, 'q1', 'Local edit')), 'quiz-1');
    expect(boot.rebases).toHaveLength(1);
    const present = viewSnapshot(boot.history.present, boot.rebases);
    expect(present).toEqual(stored);
    // Undoing the local step keeps the other device's rename and question.
    const undone = viewSnapshot(undoHistory.undo(boot.history).present, boot.rebases);
    expect(undone.title).toBe('Renamed elsewhere');
    expect(ids(undone)).toContain('remote-1');
    expect(undone.questions[0].question).toBe('Question q1');
  });
});
