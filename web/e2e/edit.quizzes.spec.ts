import type { Page } from '@playwright/test';
import {
  test,
  expect,
  crashAndReopen,
  goOffline,
  goOnline,
  returnToTab,
  waitForDraft,
  waitForServiceWorker,
  waitForSynced,
  type ApiClient,
  type Db,
  type SeedQuestion,
} from './support/fixtures';

// ───────────────────────────── what a quiz looks like ─────────────────────────────

interface QuestionRow {
  id: string;
  question: string;
  options: string[];
  correctAnswer: number;
  explanation: string;
}

/** Everything the quiz editor edits — the same shape on screen, in the test's model, on the server and in the database. */
interface QuizState {
  title: string;
  description: string;
  difficulty: string | null;
  category: string | null;
  tags: string[];
  questions: QuestionRow[];
}

const ids = (state: QuizState): string[] => state.questions.map((question) => question.id);
const sorted = (values: readonly string[]): string[] => [...values].sort();

/** The editor's rows and quiz details, read from the page as the student sees them. */
async function readScreen(page: Page): Promise<QuizState> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="quiz-edit-page"]');
    if (!root) throw new Error('The quiz editor is not on screen');
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="edit-row"]'));
    rows.forEach((row, index) => {
      // The row's own idea of where it is must agree with where it is drawn.
      if (row.getAttribute('data-index') !== String(index)) throw new Error(`Row ${index} says it is row ${row.getAttribute('data-index')}`);
      if (row.querySelector('h3')?.textContent !== `Question ${index + 1}`) throw new Error(`Row ${index} is headed "${row.querySelector('h3')?.textContent}"`);
    });
    return {
      title: root.querySelector<HTMLInputElement>('[data-testid="quiz-title-input"]')?.value ?? '',
      description: root.querySelector<HTMLTextAreaElement>('[data-testid="quiz-description-input"]')?.value ?? '',
      difficulty: root.querySelector<HTMLSelectElement>('[data-testid="quiz-difficulty-select"]')?.value || null,
      category: root.querySelector<HTMLSelectElement>('[data-testid="quiz-category-select"]')?.value || null,
      tags: Array.from(root.querySelectorAll('[data-testid="tag-chip"] > span'), (chip) => chip.getAttribute('title') ?? ''),
      questions: rows.map((row) => ({
        id: row.getAttribute('data-question-id') ?? '',
        question: row.querySelector<HTMLTextAreaElement>('[data-testid="question-text-input"]')?.value ?? '',
        options: Array.from(row.querySelectorAll<HTMLInputElement>('[data-testid="option-input"]'), (input) => input.value),
        correctAnswer: Array.from(row.querySelectorAll<HTMLInputElement>('[data-testid="option-correct"]')).findIndex((radio) => radio.checked),
        explanation: row.querySelector<HTMLTextAreaElement>('[data-testid="question-explanation-input"]')?.value ?? '',
      })),
    };
  });
}

const rowIds = (page: Page): Promise<string[]> =>
  page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="edit-row"]'), (row) => row.getAttribute('data-question-id') ?? ''));

function toQuestionRows(questions: unknown): QuestionRow[] {
  return (Array.isArray(questions) ? (questions as Array<Record<string, unknown>>) : []).map((question) => ({
    id: String(question.id),
    question: String(question.question ?? ''),
    options: ((question.options as unknown[] | undefined) ?? []).map(String),
    correctAnswer: Number(question.correctAnswer),
    explanation: typeof question.explanation === 'string' ? question.explanation : '',
  }));
}

/** The quiz as the server holds it (what any other device would be given). */
async function readServer(client: ApiClient, quizId: string): Promise<QuizState> {
  const quiz = (await client.quizzes()).find((entry) => entry.id === quizId);
  if (!quiz) throw new Error(`The server has no live quiz ${quizId}`);
  return {
    title: quiz.title,
    description: (quiz.data.description as string | null | undefined) ?? '',
    difficulty: (quiz.data.difficulty as string | null | undefined) ?? null,
    category: (quiz.data.category as string | null | undefined) ?? null,
    tags: (quiz.data.tags as string[] | undefined) ?? [],
    questions: toQuestionRows(quiz.questions),
  };
}

/** The same, straight from the table. */
async function readDatabase(db: Db, quizId: string): Promise<QuizState> {
  const row = await db.one<{
    title: string;
    description: string | null;
    difficulty: string | null;
    category: string | null;
    tags: string[] | null;
    questions: unknown;
    question_count: number;
  }>('SELECT title, description, difficulty, category, tags, questions, question_count FROM quizzes WHERE id = $1::uuid', [quizId]);
  if (!row) throw new Error(`The database has no quiz ${quizId}`);
  const questions = toQuestionRows(row.questions);
  expect(row.question_count, 'the stored question count matches the stored questions').toBe(questions.length);
  return {
    title: row.title,
    description: row.description ?? '',
    difficulty: row.difficulty ?? null,
    category: row.category ?? null,
    tags: row.tags ?? [],
    questions,
  };
}

/** The editor says "Saved" and the app has sent everything to the server. */
async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
  await waitForSynced(page);
  await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
}

/** From now on, every value the editor's save status takes is remembered in the page. */
async function recordSaveStates(page: Page): Promise<void> {
  await page.evaluate(() => {
    const status = document.querySelector('[data-testid="edit-save-status"]');
    if (!status) throw new Error('No save status on screen');
    const seen = [status.getAttribute('data-state') ?? ''];
    (window as unknown as { __saveStates: string[] }).__saveStates = seen;
    new MutationObserver(() => {
      const state = status.getAttribute('data-state') ?? '';
      if (seen[seen.length - 1] !== state) seen.push(state);
    }).observe(status, { attributes: true, attributeFilter: ['data-state'] });
  });
}

const recordedSaveStates = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __saveStates: string[] }).__saveStates);

// ───────────────────────────── the test's own model of the editor ─────────────────────────────

/** The editor keeps at most this many undo steps (QuizEditPage). */
const HISTORY_LIMIT = 100;

/** Undo history as the test expects it: every step is a whole state. */
class Timeline<T> {
  past: T[] = [];
  future: T[] = [];

  constructor(public present: T) {}

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  commit(next: T): void {
    this.past.push(this.present);
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.present = next;
    this.future = [];
  }

  undo(): void {
    const previous = this.past.pop();
    if (previous === undefined) throw new Error('The model has nothing to undo');
    this.future.unshift(this.present);
    this.present = previous;
  }

  redo(): void {
    const next = this.future.shift();
    if (next === undefined) throw new Error('The model has nothing to redo');
    this.past.push(this.present);
    this.present = next;
  }

  /** Every state the history holds. */
  all(): T[] {
    return [...this.past, this.present, ...this.future];
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Drives the quiz editor the way a student does and keeps the expected state
 * next to it. Every action is one undo step in the model, exactly as the
 * editor promises: a fill of one field, one press of a button.
 */
class QuizEditor {
  readonly timeline: Timeline<QuizState>;
  /** Check the whole screen against the model after every single action. */
  verifyEach = true;

  constructor(
    public page: Page,
    start: QuizState,
  ) {
    this.timeline = new Timeline(structuredClone(start));
  }

  get present(): QuizState {
    return this.timeline.present;
  }

  private rows() {
    return this.page.getByTestId('edit-row');
  }

  private async changed(change: (draft: QuizState) => void, what: string): Promise<void> {
    const next = structuredClone(this.present);
    change(next);
    this.timeline.commit(next);
    if (this.verifyEach) await this.expectScreen(`after ${what}`);
  }

  async expectScreen(when = ''): Promise<void> {
    await expect.poll(() => readScreen(this.page), { message: `The editor shows exactly the expected quiz ${when}`.trim() }).toEqual(this.present);
  }

  async expectButtons(): Promise<void> {
    const undo = this.page.getByTestId('edit-undo');
    const redo = this.page.getByTestId('edit-redo');
    if (this.timeline.canUndo) await expect(undo).toBeEnabled();
    else await expect(undo).toBeDisabled();
    if (this.timeline.canRedo) await expect(redo).toBeEnabled();
    else await expect(redo).toBeDisabled();
  }

  async typeTitle(text: string): Promise<void> {
    await this.page.getByTestId('quiz-title-input').fill(text);
    await this.changed((quiz) => {
      quiz.title = text;
    }, 'typing the title');
  }

  async typeDescription(text: string): Promise<void> {
    await this.page.getByTestId('quiz-description-input').fill(text);
    await this.changed((quiz) => {
      quiz.description = text;
    }, 'typing the description');
  }

  async typeQuestion(index: number, text: string): Promise<void> {
    await this.rows().nth(index).getByTestId('question-text-input').fill(text);
    await this.changed((quiz) => {
      quiz.questions[index].question = text;
    }, `typing question ${index + 1}`);
  }

  async typeOption(index: number, option: number, text: string): Promise<void> {
    await this.rows().nth(index).getByTestId('option-input').nth(option).fill(text);
    await this.changed((quiz) => {
      quiz.questions[index].options[option] = text;
    }, `typing option ${option + 1} of question ${index + 1}`);
  }

  async typeExplanation(index: number, text: string): Promise<void> {
    await this.rows().nth(index).getByTestId('question-explanation-input').fill(text);
    await this.changed((quiz) => {
      quiz.questions[index].explanation = text;
    }, `typing the explanation of question ${index + 1}`);
  }

  async markCorrect(index: number, option: number): Promise<void> {
    await this.rows().nth(index).getByTestId('option-correct').nth(option).check();
    await this.changed((quiz) => {
      quiz.questions[index].correctAnswer = option;
    }, `marking option ${option + 1} of question ${index + 1} correct`);
  }

  async addOption(index: number): Promise<void> {
    await this.rows().nth(index).getByTestId('option-add').click();
    await this.changed((quiz) => {
      quiz.questions[index].options.push('');
    }, `adding an option to question ${index + 1}`);
  }

  async removeOption(index: number, option: number): Promise<void> {
    await this.rows().nth(index).getByTestId('option-remove').nth(option).click();
    await this.changed((quiz) => {
      const question = quiz.questions[index];
      question.options.splice(option, 1);
      // The mark follows its option; removing the marked option itself falls to the one that takes its place.
      if (option < question.correctAnswer) question.correctAnswer -= 1;
      question.correctAnswer = Math.min(Math.max(question.correctAnswer, 0), question.options.length - 1);
    }, `removing option ${option + 1} of question ${index + 1}`);
  }

  /** Presses Add; returns the new question's id. */
  async add(): Promise<string> {
    const before = this.present.questions.length;
    await this.page.getByTestId('edit-add').click();
    await expect(this.rows()).toHaveCount(before + 1);
    const id = (await this.rows().nth(before).getAttribute('data-question-id')) ?? '';
    expect(id, 'a new question has its own id').not.toBe('');
    expect(ids(this.present), 'the new question is not a copy of an existing one').not.toContain(id);
    await this.changed((quiz) => {
      quiz.questions.push({ id, question: '', options: ['', '', '', ''], correctAnswer: 0, explanation: '' });
    }, 'Add');
    return id;
  }

  async remove(index: number): Promise<void> {
    await this.rows().nth(index).getByTestId('row-remove').click();
    await this.changed((quiz) => {
      quiz.questions.splice(index, 1);
    }, `removing question ${index + 1}`);
  }

  async move(index: number, delta: -1 | 1): Promise<void> {
    await this.rows()
      .nth(index)
      .getByTestId(delta === -1 ? 'row-up' : 'row-down')
      .click();
    await this.changed((quiz) => {
      const [question] = quiz.questions.splice(index, 1);
      quiz.questions.splice(index + delta, 0, question);
    }, `moving question ${index + 1} ${delta === -1 ? 'up' : 'down'}`);
  }

  /** Presses Shuffle. The new order is the editor's choice; it must be the same questions in a different order. */
  async shuffle(): Promise<string[]> {
    const before = ids(this.present);
    await this.page.getByTestId('edit-shuffle').click();
    let after: string[] = [];
    await expect
      .poll(
        async () => {
          after = await rowIds(this.page);
          return after.join() !== before.join();
        },
        { message: 'Shuffle changes the order' },
      )
      .toBe(true);
    expect(sorted(after), 'Shuffle keeps exactly the same questions').toEqual(sorted(before));
    await this.changed((quiz) => {
      const byId = new Map(quiz.questions.map((question) => [question.id, question]));
      quiz.questions = after.map((id) => byId.get(id) as QuestionRow);
    }, 'Shuffle');
    return after;
  }

  async addTag(tag: string): Promise<void> {
    const input = this.page.getByTestId('quiz-tags-input');
    await input.fill(tag);
    await input.press('Enter');
    await this.changed((quiz) => {
      quiz.tags.push(tag);
    }, `adding the tag "${tag}"`);
  }

  async removeTag(index: number): Promise<void> {
    const tag = this.present.tags[index];
    await this.page.getByRole('button', { name: `Remove tag ${tag}`, exact: true }).click();
    await this.changed((quiz) => {
      quiz.tags.splice(index, 1);
    }, `removing the tag "${tag}"`);
  }

  async setCategory(value: string): Promise<void> {
    await this.page.getByTestId('quiz-category-select').selectOption(value);
    await this.changed((quiz) => {
      quiz.category = value === '' ? null : value;
    }, `choosing the category "${value}"`);
  }

  async setDifficulty(value: string): Promise<void> {
    await this.page.getByTestId('quiz-difficulty-select').selectOption(value);
    await this.changed((quiz) => {
      quiz.difficulty = value === '' ? null : value;
    }, `choosing the difficulty "${value}"`);
  }

  async undo(): Promise<void> {
    await this.page.getByTestId('edit-undo').click();
    this.timeline.undo();
    if (this.verifyEach) await this.expectScreen(`after Undo (${this.timeline.past.length} steps left)`);
  }

  async redo(): Promise<void> {
    await this.page.getByTestId('edit-redo').click();
    this.timeline.redo();
    if (this.verifyEach) await this.expectScreen(`after Redo (${this.timeline.future.length} steps left)`);
  }

  /** Changes every state of the history at once: what another device's edit does to this editor. */
  applyEverywhere(change: (quiz: QuizState) => void): void {
    this.timeline.all().forEach(change);
  }
}

// ───────────────────────────── set-up ─────────────────────────────

const makeQuestions = (count: number): SeedQuestion[] =>
  Array.from({ length: count }, (_, index) => ({
    question: `Seeded question ${index + 1}?`,
    options: [`Q${index + 1} option A`, `Q${index + 1} option B`, `Q${index + 1} option C`, `Q${index + 1} option D`],
    correctAnswer: index % 4,
    explanation: index % 2 === 0 ? `Because of reason ${index + 1}` : '',
  }));

const draftKey = (quizId: string): string => `quiz-edit:${quizId}`;

type DraftTarget =
  | { field: 'title' }
  | { field: 'description' }
  | { field: 'question'; id: string }
  | { field: 'explanation'; id: string }
  | { field: 'option'; id: string; index: number };

interface QuizDraft {
  history: { past: Array<{ doc: QuizState }>; present: { doc: QuizState }; future: Array<{ doc: QuizState }> };
  pending: { target: DraftTarget; value: string } | null;
}

/** True when the editor's draft on the device shows exactly `expected` (typed text included). */
function draftShows(draft: QuizDraft, expected: QuizState): boolean {
  const shown = structuredClone(draft.history.present.doc);
  const pending = draft.pending;
  if (pending) {
    const target = pending.target;
    if (target.field === 'title') shown.title = pending.value;
    else if (target.field === 'description') shown.description = pending.value;
    else {
      const question = shown.questions.find((entry) => entry.id === target.id);
      if (question) {
        if (target.field === 'question') question.question = pending.value;
        else if (target.field === 'explanation') question.explanation = pending.value;
        else question.options[target.index] = pending.value;
      }
    }
  }
  const plain = (quiz: QuizState) =>
    JSON.stringify({
      title: quiz.title,
      description: quiz.description,
      difficulty: quiz.difficulty ?? null,
      category: quiz.category ?? null,
      tags: quiz.tags,
      questions: quiz.questions.map(({ id, question, options, correctAnswer, explanation }) => ({ id, question, options, correctAnswer, explanation })),
    });
  return plain(shown) === plain(expected);
}

const test$ = test.extend<{
  /** Seeds a quiz on the server, signs the test's page in straight on its editor and returns a driver for it. */
  openQuiz: (options?: { questions?: number; title?: string }) => Promise<{ quizId: string; editor: QuizEditor; start: QuizState; client: ApiClient }>;
}>({
  openQuiz: async ({ page, user, api, signInAs }, provide) => {
    await provide(async (options = {}) => {
      const client = api(user);
      const title = options.title ?? 'Cell biology';
      const questions = makeQuestions(options.questions ?? 5);
      const quiz = await client.seedQuiz({ title, questions, description: 'Chapter 3' });
      const start: QuizState = {
        title,
        description: 'Chapter 3',
        difficulty: null,
        category: null,
        tags: [],
        questions: questions.map((question, index) => ({
          id: quiz.questionIds[index],
          question: question.question,
          options: [...question.options],
          correctAnswer: question.correctAnswer,
          explanation: question.explanation ?? '',
        })),
      };
      await signInAs(page, user, { route: `/quiz/${quiz.id}/edit` });
      await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
      const editor = new QuizEditor(page, start);
      await editor.expectScreen('when it opens');
      await editor.expectButtons();
      return { quizId: quiz.id, editor, start, client };
    });
  },
});

// ───────────────────────────── the tests ─────────────────────────────

test$.describe('editing a quiz', () => {
  test$('a new question that is typed into goes from "Saving…" to "Saved" and is on the server', async ({ page, db, openQuiz }) => {
    const { quizId, editor, client } = await openQuiz({ questions: 3 });

    await recordSaveStates(page);
    const id = await editor.add();
    // The cursor is in the new question, ready to type.
    await expect(page.locator(`[data-question-id="${id}"]`).getByTestId('question-text-input')).toBeFocused();
    await editor.typeQuestion(3, 'Which organelle makes ATP?');
    await editor.typeOption(3, 0, 'The nucleus');
    await editor.typeOption(3, 1, 'The mitochondrion');
    await editor.typeOption(3, 2, 'The ribosome');
    await editor.typeOption(3, 3, 'The Golgi apparatus');
    await editor.markCorrect(3, 1);
    await editor.typeExplanation(3, 'Oxidative phosphorylation happens there.');

    await waitSaved(page);
    const states = await recordedSaveStates(page);
    expect(states[0]).toBe('saved');
    expect(states).toContain('saving');
    expect(states[states.length - 1]).toBe('saved');
    expect(states).not.toContain('error');
    await expect(page.getByTestId('edit-save-status')).toHaveText('Saved');

    const server = await readServer(client, quizId);
    expect(server).toEqual(editor.present);
    expect(server.questions[3]).toEqual({
      id,
      question: 'Which organelle makes ATP?',
      options: ['The nucleus', 'The mitochondrion', 'The ribosome', 'The Golgi apparatus'],
      correctAnswer: 1,
      explanation: 'Oxidative phosphorylation happens there.',
    });
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
    // Complete now: nothing is flagged.
    await expect(page.getByTestId('edit-incomplete-note')).toHaveCount(0);
    await expect(page.getByTestId('question-invalid')).toHaveCount(0);
  });

  test$('a removed question is gone everywhere; Undo brings back the very same question in the same place; Redo removes it again', async ({ page, db, openQuiz }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 5 });
    const removed = start.questions[2];

    await editor.remove(2);
    await expect(page.locator(`[data-question-id="${removed.id}"]`)).toHaveCount(0);
    await expect(page.getByTestId('edit-row')).toHaveCount(4);
    await waitSaved(page);
    expect(ids(await readServer(client, quizId))).not.toContain(removed.id);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);

    await editor.undo();
    // Same id, same text, same options, same place: the third question again.
    const restoredRow = page.getByTestId('edit-row').nth(2);
    await expect(restoredRow).toHaveAttribute('data-question-id', removed.id);
    await expect(restoredRow.getByTestId('question-text-input')).toHaveValue(removed.question);
    await expect(restoredRow.getByTestId('option-input').nth(3)).toHaveValue(removed.options[3]);
    await expect(restoredRow.getByTestId('option-correct').nth(removed.correctAnswer)).toBeChecked();
    await expect(restoredRow.getByTestId('question-explanation-input')).toHaveValue(removed.explanation);
    expect(editor.present).toEqual(start);
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(start);
    expect(await readDatabase(db, quizId)).toEqual(start);

    await editor.redo();
    await expect(page.locator(`[data-question-id="${removed.id}"]`)).toHaveCount(0);
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(ids(await readDatabase(db, quizId))).not.toContain(removed.id);
    await editor.expectButtons();
  });

  test$('reordering with the arrows: the order on screen is the order on the server and on a second device', async ({ page, user, db, openQuiz, newDevice }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 6 });

    // A second device already has the same editor open.
    const other = await newDevice(user, { route: `/quiz/${quizId}/edit` });
    await expect.poll(() => rowIds(other.page)).toEqual(ids(start));

    await expect(page.getByTestId('edit-row').first().getByTestId('row-up')).toBeDisabled();
    await expect(page.getByTestId('edit-row').last().getByTestId('row-down')).toBeDisabled();

    await editor.move(0, 1); // 2 1 3 4 5 6
    await editor.move(1, 1); // 2 3 1 4 5 6
    await editor.move(5, -1); // 2 3 1 4 6 5
    await editor.move(4, -1); // 2 3 1 6 4 5
    const [q1, q2, q3, q4, q5, q6] = ids(start);
    expect(ids(editor.present)).toEqual([q2, q3, q1, q6, q4, q5]);

    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);

    // The device that was open all along shows the new order when the student looks at it …
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    // … and a device that opens the quiz only now starts with it.
    const third = await newDevice(user, { route: `/quiz/${quizId}/edit` });
    await expect.poll(() => readScreen(third.page)).toEqual(editor.present);
  });

  test$('Shuffle keeps the same questions in a new order; Undo restores the exact old order; Redo the exact shuffled one', async ({ page, db, openQuiz }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 8 });

    const shuffled = await editor.shuffle();
    expect(shuffled).not.toEqual(ids(start));
    expect(sorted(shuffled)).toEqual(sorted(ids(start)));
    expect(new Set(shuffled).size).toBe(8);
    await waitSaved(page);
    expect(ids(await readServer(client, quizId))).toEqual(shuffled);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);

    // A second shuffle is again a different order of the same questions.
    const again = await editor.shuffle();
    expect(again).not.toEqual(shuffled);

    await editor.undo();
    expect(await rowIds(page)).toEqual(shuffled);
    await editor.undo();
    expect(await rowIds(page)).toEqual(ids(start));
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(start);
    expect(await readDatabase(db, quizId)).toEqual(start);

    await editor.redo();
    expect(await rowIds(page)).toEqual(shuffled);
    await waitSaved(page);
    expect(ids(await readServer(client, quizId))).toEqual(shuffled);
    await editor.redo();
    expect(await rowIds(page)).toEqual(again);
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
  });

  test$('Undo never drops an edit: every step back and every step forward is exactly the state it was', async ({ page, db, openQuiz }) => {
    test$.setTimeout(150_000);
    const { quizId, editor, start, client } = await openQuiz({ questions: 5, title: 'Undo quiz' });

    // Nothing below waits for "Saved": the student just keeps going.
    await editor.typeQuestion(0, 'First question, rewritten?');
    await editor.typeOption(0, 2, 'A rewritten option');
    await editor.typeExplanation(2, 'A new explanation for the third question');
    await editor.typeTitle('Undo quiz, renamed once');
    await editor.typeDescription('Chapters 3 and 4');
    await editor.markCorrect(1, 3);
    await editor.add();
    await editor.typeQuestion(5, 'A brand-new question?');
    await editor.typeOption(5, 0, 'Yes');
    await editor.typeOption(5, 1, 'No');
    await editor.removeOption(5, 3);
    await editor.removeOption(5, 2);
    await editor.markCorrect(5, 1);
    await editor.remove(1);
    await editor.move(3, -1);
    await editor.move(0, 1);
    await editor.shuffle();
    await editor.addTag('biology');
    await editor.addTag('exam week');
    await editor.setCategory('science');
    await editor.setDifficulty('hard');
    await editor.removeTag(0);
    await editor.addOption(2);
    await editor.typeOption(2, editor.present.questions[2].options.length - 1, 'One more option');
    await editor.typeTitle('Undo quiz, renamed twice');
    await editor.typeQuestion(1, 'Typed after the rename?');
    await editor.shuffle();
    await editor.setCategory('history');
    await editor.remove(4);

    // Typing and pressing Undo at once, long before "Saved" can show.
    const beforeTyping = structuredClone(editor.present);
    editor.verifyEach = false;
    await editor.typeExplanation(3, 'Typed and undone at once');
    editor.verifyEach = true;
    await editor.undo();
    expect(editor.present).toEqual(beforeTyping);
    await editor.redo();
    expect(editor.present.questions[3].explanation).toBe('Typed and undone at once');

    const final = structuredClone(editor.present);
    const steps = editor.timeline.past.length;
    expect(steps).toBe(30);

    // All the way back, one press at a time (each press is checked against the whole screen).
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(start);
    expect(await readDatabase(db, quizId)).toEqual(start);

    // And all the way forward again.
    for (let step = 0; step < steps; step += 1) await editor.redo();
    expect(editor.present).toEqual(final);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(final);
    expect(await readDatabase(db, quizId)).toEqual(final);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
  });

  for (const seed of [7, 1984, 31337]) {
    test$(`Undo, Redo, Shuffle, Add and Remove pressed as fast as possible end exactly where they should (seed ${seed})`, async ({ page, db, openQuiz }) => {
      test$.setTimeout(150_000);
      const { quizId, editor, client } = await openQuiz({ questions: 8 });
      editor.verifyEach = false;
      const random = mulberry32(seed);
      const counts = { undo: 0, redo: 0, shuffle: 0, add: 0, remove: 0 };

      for (let action = 0; action < 70; action += 1) {
        const size = editor.present.questions.length;
        const choices: Array<keyof typeof counts> = [];
        if (editor.timeline.canUndo) choices.push('undo', 'undo', 'undo');
        if (editor.timeline.canRedo) choices.push('redo', 'redo');
        if (size >= 2) choices.push('shuffle', 'shuffle');
        if (size < 14) choices.push('add', 'add');
        if (size > 3) choices.push('remove', 'remove');
        const choice = choices[Math.floor(random() * choices.length)];
        counts[choice] += 1;
        if (choice === 'undo') await editor.undo();
        else if (choice === 'redo') await editor.redo();
        else if (choice === 'shuffle') await editor.shuffle();
        else if (choice === 'add') await editor.add();
        else await editor.remove(Math.floor(random() * size));
      }
      // The sequence really mixed everything.
      for (const [name, count] of Object.entries(counts)) expect(count, `${name} was pressed`).toBeGreaterThan(3);

      await editor.expectScreen('after the burst');
      await editor.expectButtons();
      const shown = ids(await readScreen(page));
      expect(new Set(shown).size, 'no row is shown twice').toBe(shown.length);

      await waitSaved(page);
      await editor.expectScreen('once everything is saved');
      const server = await readServer(client, quizId);
      expect(server).toEqual(editor.present);
      expect(new Set(ids(server)).size, 'no question is on the server twice').toBe(server.questions.length);
      expect(await readDatabase(db, quizId)).toEqual(editor.present);
      await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

      // The history survived the burst too: everything can still be walked back to the first state.
      editor.verifyEach = true;
      while (editor.timeline.canUndo) await editor.undo();
      await waitSaved(page);
      expect(await readServer(client, quizId)).toEqual(editor.present);
      expect(await readDatabase(db, quizId)).toEqual(editor.present);
    });
  }

  test$('after a reload the edits are there and Undo still steps back through every one of them', async ({ page, db, openQuiz }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 6 });

    await editor.typeQuestion(0, 'Edited before the reload?');
    await editor.remove(2);
    await editor.move(1, 1);
    await editor.shuffle();
    await editor.add();
    await editor.addTag('chapter 4');
    // The last thing typed is still "being typed" when the page reloads.
    await editor.typeOption(5, 0, 'Typed just before the reload');
    const beforeReload = structuredClone(editor.present);

    await page.reload();
    await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
    await editor.expectScreen('after the reload');
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(beforeReload);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(7);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(start);

    for (let step = 0; step < 4; step += 1) await editor.redo();
    await waitSaved(page);
    expect(await readScreen(page)).toEqual(editor.present);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
  });

  test$('after the tab crashes the edits are there and Undo still steps back through every one of them', async ({ page, db, openQuiz }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 6 });

    await editor.typeTitle('Renamed before the crash');
    await editor.typeOption(1, 2, 'Edited before the crash');
    await editor.remove(4);
    await editor.shuffle();
    await editor.move(2, -1);
    await editor.setDifficulty('easy');
    // Still being typed when the tab dies.
    await editor.typeQuestion(0, 'Half a sentence, then the tab cra');
    const beforeCrash = structuredClone(editor.present);

    await waitForDraft<QuizDraft>(page, draftKey(quizId), (draft) => draftShows(draft, beforeCrash));
    editor.page = await crashAndReopen(page);
    const reopened = editor.page;
    await expect(reopened.getByTestId('quiz-edit-page')).toBeVisible();
    await editor.expectScreen('after the crash');
    await editor.expectButtons();
    await waitSaved(reopened);
    expect(await readServer(client, quizId)).toEqual(beforeCrash);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(7);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(reopened);
    expect(await readServer(client, quizId)).toEqual(start);

    for (let step = 0; step < steps - 2; step += 1) await editor.redo();
    await waitSaved(reopened);
    expect(await readScreen(reopened)).toEqual(editor.present);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
  });

  test$('Undo and more edits while offline all reach the server once the connection is back', async ({ page, context, db, openQuiz }) => {
    const { quizId, editor, client } = await openQuiz({ questions: 6 });

    await editor.typeQuestion(0, 'Edited while online?');
    await editor.remove(3);
    await editor.shuffle();
    await editor.typeTitle('Edited while online');
    await waitSaved(page);
    const online = structuredClone(editor.present);
    expect(await readServer(client, quizId)).toEqual(online);

    await waitForServiceWorker(page);
    await goOffline(context);
    await editor.undo(); // the title
    await editor.undo(); // the shuffle
    await editor.undo(); // the removed question is back
    await editor.typeOption(4, 1, 'Edited while offline');
    await editor.move(0, 1);
    await editor.shuffle();
    await editor.undo();
    await editor.add();
    await editor.typeQuestion(6, 'Written offline?');
    await editor.typeOption(6, 0, 'Also written offline');

    // Safe on this device; nothing has reached the server.
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    expect(await readServer(client, quizId)).toEqual(online);

    await goOnline(context);
    await waitSaved(page);
    await editor.expectScreen('after reconnecting');
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

    // Undo still works across the reconnection.
    await editor.undo();
    await editor.undo();
    await editor.undo();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
  });

  test$('Undo on one device does not wipe what a second device changed in another question', async ({ page, user, db, openQuiz, newDevice }) => {
    const { quizId, editor, start, client } = await openQuiz({ questions: 5 });

    // Device A builds up some undo history.
    await editor.typeQuestion(0, 'A rewrote the first question?');
    await editor.typeOption(1, 0, 'A rewrote an option of the second');
    await editor.move(3, 1);
    await waitSaved(page);

    // Device B changes a different question (the third) and syncs.
    const other = await newDevice(user, { route: `/quiz/${quizId}/edit` });
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    const third = other.page.locator(`[data-question-id="${start.questions[2].id}"]`);
    await third.getByTestId('question-explanation-input').fill('B rewrote the third explanation');
    await third.getByTestId('question-explanation-input').blur();
    await waitSaved(other.page);

    // A sees B's change arrive, in every step of its history.
    editor.applyEverywhere((quiz) => {
      const question = quiz.questions.find((entry) => entry.id === start.questions[2].id);
      if (question) question.explanation = 'B rewrote the third explanation';
    });
    await returnToTab(page);
    await editor.expectScreen('once B’s change has arrived');

    // A undoes everything it did. B's change stays.
    while (editor.timeline.canUndo) await editor.undo();
    await expect(page.locator(`[data-question-id="${start.questions[2].id}"]`).getByTestId('question-explanation-input')).toHaveValue('B rewrote the third explanation');
    await waitSaved(page);
    const undone: QuizState = structuredClone(start);
    undone.questions[2].explanation = 'B rewrote the third explanation';
    expect(editor.present).toEqual(undone);
    expect(await readServer(client, quizId)).toEqual(undone);
    expect(await readDatabase(db, quizId)).toEqual(undone);

    // B changes yet another question; A, without having seen it, redoes one of its own edits.
    const fifth = other.page.locator(`[data-question-id="${start.questions[4].id}"]`);
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(undone);
    await fifth.getByTestId('question-text-input').fill('B rewrote the fifth question?');
    await fifth.getByTestId('question-text-input').blur();
    await waitSaved(other.page);
    await expect.poll(async () => (await readServer(client, quizId)).questions[4].question).toBe('B rewrote the fifth question?');

    await page.getByTestId('edit-redo').click();
    editor.timeline.redo();
    editor.applyEverywhere((quiz) => {
      const question = quiz.questions.find((entry) => entry.id === start.questions[4].id);
      if (question) question.question = 'B rewrote the fifth question?';
    });
    await waitSaved(page);
    await returnToTab(page);
    await editor.expectScreen('after A redid its edit and B’s second change arrived');
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(editor.present.questions[0].question).toBe('A rewrote the first question?');
    expect(editor.present.questions[2].explanation).toBe('B rewrote the third explanation');
    expect(editor.present.questions[4].question).toBe('B rewrote the fifth question?');

    // And B ends up with the same quiz.
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
    await expect(other.page.getByTestId('conflict-banner')).toHaveCount(0);
  });

  test$('unfinished questions are flagged and saved, never silently dropped; Done returns to the list', async ({ page, db, openQuiz }) => {
    const { quizId, editor, client } = await openQuiz({ questions: 2, title: 'Unfinished business' });
    await expect(page.getByTestId('edit-incomplete-note')).toHaveCount(0);

    // An empty new question is saved as it is, and flagged.
    const blankId = await editor.add();
    const blankRow = page.locator(`[data-question-id="${blankId}"]`);
    await expect(blankRow).toHaveAttribute('data-invalid', 'true');
    await expect(blankRow.getByTestId('question-invalid')).toContainText('Saved, but not ready to be asked yet');
    await expect(blankRow.getByTestId('question-invalid')).toContainText('The question text is empty.');
    await expect(blankRow.getByTestId('question-invalid')).toContainText('4 options are empty.');
    await expect(page.getByTestId('edit-incomplete-note')).toContainText('1 question is not finished');
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect((await readServer(client, quizId)).questions[2]).toEqual({ id: blankId, question: '', options: ['', '', '', ''], correctAnswer: 0, explanation: '' });

    // Starting is refused, with the reason; the editor stays open.
    await page.getByTestId('edit-start').click();
    await expect(page.locator('#_rht_toaster [role="status"]').filter({ hasText: 'Question 3 is incomplete' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/quiz/${quizId}/edit$`));

    // Half filled in: the flag says exactly what is still missing.
    await editor.typeQuestion(2, 'A question with one option still to come?');
    await editor.typeOption(2, 0, 'First');
    await editor.typeOption(2, 1, 'Second');
    await editor.typeOption(2, 2, 'Third');
    await expect(blankRow.getByTestId('question-invalid')).toContainText('One option is empty.');
    await expect(blankRow.getByTestId('question-invalid')).not.toContainText('The question text is empty.');

    // A second unfinished question, then Done.
    await editor.add();
    await expect(page.getByTestId('edit-incomplete-note')).toContainText('2 questions are not finished');
    await page.getByTestId('edit-done').click();
    await expect(page).toHaveURL(/\/quizzes$/);
    const listed = page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);
    await expect(listed.getByTestId('card-title')).toHaveText('Unfinished business');
    await expect(listed.getByTestId('card-question-count')).toHaveText('4');

    await waitForSynced(page);
    expect(await readServer(client, quizId)).toEqual(editor.present);
    expect(await readDatabase(db, quizId)).toEqual(editor.present);
    expect((await readServer(client, quizId)).questions).toHaveLength(4);

    // The list refuses to start it too, and says why.
    await listed.getByTestId('card-start').click();
    await expect(page.locator('#_rht_toaster [role="status"]').filter({ hasText: 'Questions 3, 4 are incomplete' })).toBeVisible();
    await expect(page).toHaveURL(/\/quizzes$/);

    // Opening the editor again shows both unfinished questions, still flagged.
    await listed.getByTestId('card-edit').click();
    await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
    await expect.poll(() => readScreen(page)).toEqual(editor.present);
    await expect(page.getByTestId('question-invalid')).toHaveCount(2);
    await expect(page.getByTestId('edit-undo')).toBeDisabled();
    await expect(page.getByTestId('edit-redo')).toBeDisabled();

    // Finished: one question completed, the other removed. Now it starts.
    await page.getByTestId('edit-row').nth(2).getByTestId('option-input').nth(3).fill('Fourth');
    await page.getByTestId('edit-row').nth(3).getByTestId('row-remove').click();
    await expect(page.getByTestId('edit-incomplete-note')).toHaveCount(0);
    await expect(page.getByTestId('question-invalid')).toHaveCount(0);
    await page.getByTestId('edit-start').click();
    await expect(page).toHaveURL(new RegExp(`/quiz/${quizId}/take$`));
    await expect(page.getByTestId('quiz-take-page')).toBeVisible();
    await waitForSynced(page);
    const finished = await readServer(client, quizId);
    expect(finished.questions).toHaveLength(3);
    expect(finished.questions[2]).toEqual({
      id: blankId,
      question: 'A question with one option still to come?',
      options: ['First', 'Second', 'Third', 'Fourth'],
      correctAnswer: 0,
      explanation: '',
    });
  });

  test$('a quiz of 40 questions: add, remove, shuffle and undo are still exact', async ({ page, db, openQuiz }) => {
    test$.setTimeout(150_000);
    const { quizId, editor, start, client } = await openQuiz({ questions: 40, title: 'Forty questions' });
    await expect(page.getByTestId('edit-row')).toHaveCount(40);

    await editor.add();
    await editor.typeQuestion(40, 'Question forty-one?');
    await editor.typeOption(40, 0, 'Answer forty-one');
    await editor.remove(19);
    await editor.remove(0);
    await editor.shuffle();
    await editor.move(38, -1);
    await editor.typeExplanation(20, 'Rewritten in the middle of a long quiz');
    await editor.shuffle();
    await expect(page.getByTestId('edit-row')).toHaveCount(39);

    await waitSaved(page);
    const edited = structuredClone(editor.present);
    expect(await readServer(client, quizId)).toEqual(edited);
    expect(await readDatabase(db, quizId)).toEqual(edited);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(9);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(start);
    expect(await readDatabase(db, quizId)).toEqual(start);

    for (let step = 0; step < steps; step += 1) await editor.redo();
    await waitSaved(page);
    expect(await readServer(client, quizId)).toEqual(edited);
    expect(await readDatabase(db, quizId)).toEqual(edited);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

    await page.getByTestId('edit-done').click();
    await expect(page).toHaveURL(/\/quizzes$/);
    await expect(page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`).getByTestId('card-question-count')).toHaveText('39');
  });
});
