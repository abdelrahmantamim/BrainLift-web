/**
 * The quiz screens on the real offline engine: real IndexedDB (fake-indexeddb),
 * the real client behind `@/sync`, and the server's own in-memory sync server
 * behind a network link the test can cut. Nothing in `@/sync` is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { sync } from '@/sync';
import type { Quiz } from '@/sync';
import { syncClient } from '@/sync/client';
import type { Engine } from '@/sync/engine';
import { FakeBrowser, FakeTab, Link, USER_A, createMemorySyncServer, openDevice, settle, type Device, type MemorySyncServer } from '@/sync/__tests__/harness';
import { resetRecordedAttempts, type AttemptDraft } from '@/components/quiz/quizAttempt';
import { toEditorDoc } from '@/components/quiz/quizEditor';
import { QuizzesPage } from './QuizzesPage';
import { QuizCreatePage } from './QuizCreatePage';
import { QuizEditPage } from './QuizEditPage';
import { QuizTakePage } from './QuizTakePage';

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@/contexts/CelebrationContext', () => ({ useCelebration: () => ({ showConfetti: vi.fn(), showLevelUp: vi.fn(), showAchievement: vi.fn() }) }));
vi.mock('@/utils/celebrationCheck', () => ({ checkCelebrations: vi.fn().mockResolvedValue(undefined) }));

/** A tab whose timers are real, so a draft becomes durable without the test moving a clock. */
class LiveTab extends FakeTab {
  setTimeout = (fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms);
  clearTimeout = (handle: unknown): void => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  };
}

interface ClientInternals {
  engine: Engine | null;
  wanted: string | null;
  startPromise: Promise<void> | null;
  unbridge: Array<() => void>;
}
const internals = syncClient as unknown as ClientInternals;

let server: MemorySyncServer;
let browser: FakeBrowser;
let tab: LiveTab;
let link: Link;
let online = true;

const engine = (): Engine => {
  if (!internals.engine) throw new Error('The sync client has no engine');
  return internals.engine;
};

async function openApp(): Promise<void> {
  tab = new LiveTab(browser);
  link = new Link(server, () => USER_A);
  link.mode = online ? 'up' : 'down';
  syncClient.configure({ transport: link, platform: tab, idbFactory: browser.idb, deviceId: 'device-ui', deviceLabel: 'Quiz screens', autoSync: false });
  await sync.start(USER_A);
}

/**
 * What reloading the page does: everything in memory is gone, IndexedDB is
 * not, and nothing gets the chance to tidy up (so no `sync.stop()`, which is
 * sign-out and would also clear the cache). The browser does announce that
 * the page is being hidden, which is when drafts are flushed.
 */
async function reloadApp(): Promise<void> {
  await settle();
  tab.fire('hidden');
  await engine().drafts.flush();
  tab.detachAll();
  browser.crashTab(tab);
  internals.unbridge.forEach((off) => off());
  internals.unbridge = [];
  internals.engine = null;
  internals.wanted = null;
  internals.startPromise = null;
  resetRecordedAttempts();
  await openApp();
}

async function setOnline(value: boolean): Promise<void> {
  online = value;
  browser.online = value;
  link.mode = value ? 'up' : 'down';
  await act(async () => {
    tab.fire(value ? 'online' : 'offline');
  });
}

const syncNow = () =>
  act(async () => {
    await engine().syncNow();
  });

const serverQuizzes = () => [...(server._state.users.get(USER_A)?.entities.quiz.values() ?? [])].map((record) => record.data as unknown as Quiz);
const serverAttempts = () => [...(server._state.users.get(USER_A)?.attempts.values() ?? [])];

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/quizzes" element={<QuizzesPage />} />
        <Route path="/quiz/create/manual" element={<QuizCreatePage />} />
        <Route path="/quiz/:id/edit" element={<QuizEditPage />} />
        <Route path="/quiz/:id/take" element={<QuizTakePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const WAIT = { timeout: 4000 };
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const rowIds = () => screen.queryAllByTestId('edit-row').map((row) => row.getAttribute('data-question-id'));
const saved = () => waitFor(() => expect(screen.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved'), WAIT);

async function seedQuiz(): Promise<Quiz> {
  const quiz = await sync.quizzes.create({
    title: 'Arithmetic',
    description: 'Sums',
    difficulty: 'easy',
    category: 'math',
    tags: ['numbers'],
    questions: [
      { id: 'q-one', question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correctAnswer: 1, explanation: 'One and one is two.' },
      { id: 'q-two', question: 'What is 2 + 2?', options: ['3', '4', '5', '6'], correctAnswer: 1 },
      { id: 'q-three', question: 'What is 3 + 3?', options: ['6', '7', '8', '9'], correctAnswer: 0 },
    ],
  });
  await engine().syncNow();
  return quiz;
}

describe('quiz screens on the real offline engine', () => {
  beforeEach(async () => {
    online = true;
    server = createMemorySyncServer();
    browser = new FakeBrowser();
    resetRecordedAttempts();
    await openApp();
  });

  afterEach(async () => {
    await sync.stop({ flushTimeoutMs: 0 });
    syncClient.configure({});
  });

  it('a quiz written offline is listed as saved on this device and reaches the server after reconnecting', async () => {
    await setOnline(false);
    renderAt('/quiz/create/manual');
    await waitFor(() => expect(screen.getByTestId('quiz-title-input')).toBeInTheDocument(), WAIT);
    type(screen.getByTestId('quiz-title-input'), 'Written on the train');
    const row = () => screen.getAllByTestId('edit-row')[0];
    type(within(row()).getByTestId('question-text-input'), 'Does this work without a connection?');
    type(within(row()).getAllByTestId('option-input')[0], 'Yes');
    type(within(row()).getAllByTestId('option-input')[1], 'No');
    click('create-quiz-save');

    // Back on the list, which reads the same local store.
    const card = await screen.findByTestId('quiz-card', undefined, WAIT);
    expect(within(card).getByTestId('card-title')).toHaveTextContent('Written on the train');
    expect(within(card).getByTestId('card-pending')).toHaveTextContent('Saved on this device');
    expect(serverQuizzes()).toHaveLength(0);
    expect(await sync.drafts.get('quiz-create')).toBeUndefined();

    await setOnline(true);
    await syncNow();
    await waitFor(() => expect(screen.queryByTestId('card-pending')).not.toBeInTheDocument(), WAIT);
    expect(serverQuizzes()).toHaveLength(1);
    expect(serverQuizzes()[0]).toMatchObject({ title: 'Written on the train', questions: [{ question: 'Does this work without a connection?', options: ['Yes', 'No', '', ''], correctAnswer: 0 }] });
  });

  it('half-typed work on the create form survives a reload', async () => {
    const first = renderAt('/quiz/create/manual');
    await waitFor(() => expect(screen.getByTestId('quiz-title-input')).toBeInTheDocument(), WAIT);
    type(screen.getByTestId('quiz-title-input'), 'Half a ti');
    type(screen.getByTestId('question-text-input'), 'Half a quest');
    first.unmount();
    await reloadApp();
    renderAt('/quiz/create/manual');
    await waitFor(() => expect(screen.getByTestId('quiz-title-input')).toHaveValue('Half a ti'), WAIT);
    expect(screen.getByTestId('question-text-input')).toHaveValue('Half a quest');
  });

  it('list filters and the view mode survive a reload', async () => {
    await seedQuiz();
    const first = renderAt('/quizzes');
    await screen.findByTestId('quiz-card', undefined, WAIT);
    await waitFor(() => expect(screen.getByTestId('quiz-search')).toBeEnabled(), WAIT);
    type(screen.getByTestId('quiz-search'), 'arith');
    click('quiz-view-list');
    first.unmount();
    await reloadApp();
    renderAt('/quizzes');
    await waitFor(() => expect(screen.getByTestId('quiz-search')).toHaveValue('arith'), WAIT);
    expect((await screen.findByTestId('quiz-list', undefined, WAIT)).getAttribute('data-view')).toBe('list');
  });

  it('editor: quick clicks all reach the store in order, a reload keeps the undo history, and undoing everything restores the quiz exactly', async () => {
    const quiz = await seedQuiz();
    const original = toEditorDoc(quiz);
    await setOnline(false);

    const first = renderAt(`/quiz/${quiz.id}/edit`);
    await waitFor(() => expect(rowIds()).toEqual(['q-one', 'q-two', 'q-three']), WAIT);
    await saved();

    // Faster than any commit can finish.
    click('edit-add');
    click('edit-add');
    click('edit-shuffle');
    click('edit-undo');
    click('edit-redo');
    fireEvent.click(within(screen.getAllByTestId('edit-row')[0]).getByTestId('row-remove'));
    fireEvent.click(within(screen.getAllByTestId('edit-row')[1]).getByTestId('row-up'));
    click('edit-undo');
    type(screen.getByTestId('quiz-title-input'), 'Arithmetic, revised');
    fireEvent.blur(screen.getByTestId('quiz-title-input'));
    const shownIds = rowIds();
    expect(shownIds).toHaveLength(4);
    await saved();

    const stored = await sync.quizzes.get(quiz.id);
    expect(stored?.questions.map((question) => question.id)).toEqual(shownIds);
    expect(stored?.title).toBe('Arithmetic, revised');
    expect(stored?.pending).toBe(true);

    first.unmount();
    await reloadApp();
    renderAt(`/quiz/${quiz.id}/edit`);
    await waitFor(() => expect(rowIds()).toEqual(shownIds), WAIT);
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Arithmetic, revised');
    expect(screen.getByTestId('edit-undo')).toBeEnabled();

    for (let guard = 0; guard < 50 && !(screen.getByTestId('edit-undo') as HTMLButtonElement).disabled; guard += 1) click('edit-undo');
    expect(rowIds()).toEqual(['q-one', 'q-two', 'q-three']);
    expect(screen.getByTestId('quiz-title-input')).toHaveValue('Arithmetic');
    await saved();
    expect(toEditorDoc((await sync.quizzes.get(quiz.id))!)).toEqual(original);

    // Redo still works after the reload, and the store follows.
    click('edit-redo');
    await saved();
    expect((await sync.quizzes.get(quiz.id))?.questions).toHaveLength(4);
    for (let guard = 0; guard < 50 && !(screen.getByTestId('edit-undo') as HTMLButtonElement).disabled; guard += 1) click('edit-undo');
    await saved();

    await setOnline(true);
    await syncNow();
    expect(serverQuizzes()).toHaveLength(1);
    expect(serverQuizzes()[0].title).toBe('Arithmetic');
    expect(serverQuizzes()[0].questions.map((question) => question.id)).toEqual(['q-one', 'q-two', 'q-three']);
    expect(engine().openConflicts('quizzes')).toEqual([]);
  });

  it('editor: an incomplete question is saved and synced, not blocked', async () => {
    const quiz = await seedQuiz();
    renderAt(`/quiz/${quiz.id}/edit`);
    await waitFor(() => expect(rowIds()).toHaveLength(3), WAIT);
    click('edit-add');
    await saved();
    await syncNow();
    expect(serverQuizzes()[0].questions).toHaveLength(4);
    expect(serverQuizzes()[0].questions[3]).toMatchObject({ question: '', options: ['', '', '', ''] });
    expect(engine().attentionItems()).toEqual([]);
    expect(screen.getByTestId('question-invalid')).toBeInTheDocument();
  });

  describe('with a second device', () => {
    let phone: Device;

    beforeEach(async () => {
      phone = await openDevice({ server });
    });

    afterEach(async () => {
      await phone.engine.stop({ flushTimeoutMs: 0 });
    });

    it('editor: a change made on another device is merged in without touching what is being typed, and nothing of either side is lost', async () => {
      const quiz = await seedQuiz();
      await phone.engine.syncNow();

      renderAt(`/quiz/${quiz.id}/edit`);
      await waitFor(() => expect(rowIds()).toHaveLength(3), WAIT);
      await saved();

      // Mid-burst here…
      type(screen.getByTestId('quiz-title-input'), 'Arithmetic II');
      // …while the phone edits the description and adds a question.
      const onPhone = (await phone.engine.quizzes.get(quiz.id))!;
      await phone.engine.quizzes.update(quiz.id, {
        description: 'Edited on the phone',
        questions: [...onPhone.questions, { id: 'from-phone', question: 'What is 9 - 4?', options: ['5', '6'], correctAnswer: 0 }],
      });
      await phone.engine.syncNow();
      await syncNow();

      await waitFor(() => expect(screen.getByTestId('quiz-description-input')).toHaveValue('Edited on the phone'), WAIT);
      expect(rowIds()).toEqual(['q-one', 'q-two', 'q-three', 'from-phone']);
      expect(screen.getByTestId('quiz-title-input')).toHaveValue('Arithmetic II');

      // A local structural edit on top of the merged list keeps the phone's question.
      fireEvent.click(within(screen.getAllByTestId('edit-row')[0]).getByTestId('row-remove'));
      await saved();
      expect((await sync.quizzes.get(quiz.id))?.questions.map((question) => question.id)).toEqual(['q-two', 'q-three', 'from-phone']);

      await syncNow();
      await phone.engine.syncNow();
      const merged = (await phone.engine.quizzes.get(quiz.id))!;
      expect(merged.title).toBe('Arithmetic II');
      expect(merged.description).toBe('Edited on the phone');
      expect(merged.questions.map((question) => question.id)).toEqual(['q-two', 'q-three', 'from-phone']);
      expect(engine().openConflicts('quizzes')).toEqual([]);
      expect(phone.engine.openConflicts('quizzes')).toEqual([]);
    });

    it('take: a quiz deleted on another device mid-attempt ends in "not found", not a crash', async () => {
      const quiz = await seedQuiz();
      await phone.engine.syncNow();
      renderAt(`/quiz/${quiz.id}/take`);
      await screen.findByTestId('quiz-question', undefined, WAIT);
      await phone.engine.quizzes.remove(quiz.id);
      await phone.engine.syncNow();
      await syncNow();
      await waitFor(() => expect(screen.getByTestId('quiz-not-found')).toBeInTheDocument(), WAIT);
    });
  });

  it('take: works offline, survives reloads, and records exactly one attempt', async () => {
    const quiz = await seedQuiz();
    const draftKey = `quiz-take:${quiz.id}`;
    await setOnline(false);

    const answer = (option: number, then: 'quiz-next' | 'quiz-finish' | null) => {
      fireEvent.click(screen.getAllByTestId('quiz-option')[option]);
      click('quiz-submit');
      if (then) click(then);
    };

    const first = renderAt(`/quiz/${quiz.id}/take`);
    await screen.findByTestId('quiz-question', undefined, WAIT);
    answer(1, 'quiz-next');
    fireEvent.click(screen.getAllByTestId('quiz-option')[3]); // picked, not submitted
    await waitFor(() => expect(syncClient.resumeItems()).toEqual([expect.objectContaining({ kind: 'quiz', id: quiz.id, detail: 'Question 2 of 3' })]), WAIT);

    // Reload in the middle of the quiz.
    first.unmount();
    await reloadApp();
    const second = renderAt(`/quiz/${quiz.id}/take`);
    const question = await screen.findByTestId('quiz-question', undefined, WAIT);
    expect(question).toHaveAttribute('data-question-id', 'q-two');
    expect(screen.getByTestId('quiz-progress')).toHaveTextContent('Question 2 of 3');
    expect(screen.getAllByTestId('quiz-option')[3]).toHaveAttribute('aria-pressed', 'true');
    expect(syncClient.resumeItems()).toHaveLength(1);

    // Finish — still offline.
    fireEvent.click(screen.getAllByTestId('quiz-option')[1]);
    click('quiz-submit');
    click('quiz-next');
    answer(2, 'quiz-finish'); // wrong
    const results = await screen.findByTestId('quiz-results', undefined, WAIT);
    expect(results).toHaveAttribute('data-score', '67');
    expect(screen.queryByText(/failed/i)).not.toBeInTheDocument();
    expect((await sync.quizzes.get(quiz.id))?.stats).toMatchObject({ attempts: 1, bestScore: 67 });
    await waitFor(() => expect(syncClient.resumeItems()).toEqual([]), WAIT);

    // Reload on the results screen. A reload keeps the stored attempt, so it
    // is put back after the screen's own "leaving" cleanup has run — and put
    // back in the worst state a crash can leave: stored, but not yet flagged.
    const finished = (await sync.drafts.get<AttemptDraft>(draftKey))!;
    expect(finished).toMatchObject({ status: 'finished', recorded: true });
    second.unmount();
    await reloadApp();
    await sync.drafts.set(draftKey, { ...finished, recorded: false });
    renderAt(`/quiz/${quiz.id}/take`);
    expect(await screen.findByTestId('quiz-results', undefined, WAIT)).toHaveAttribute('data-score', '67');
    await waitFor(async () => expect(await sync.drafts.get<AttemptDraft>(draftKey)).toMatchObject({ recorded: true }), WAIT);
    expect((await sync.quizzes.get(quiz.id))?.stats.attempts).toBe(1);

    // Back online: the server gets the one attempt.
    expect(serverAttempts()).toHaveLength(0);
    await setOnline(true);
    await syncNow();
    expect(serverAttempts()).toHaveLength(1);
    expect(serverAttempts()[0]).toMatchObject({ quizId: quiz.id, score: 67 });
    expect(engine().attentionItems()).toEqual([]);

    // Retake is a new attempt, recorded on its own.
    click('quiz-retake');
    await screen.findByTestId('quiz-question', undefined, WAIT);
    answer(1, 'quiz-next');
    answer(1, 'quiz-next');
    answer(0, 'quiz-finish');
    await waitFor(() => expect(screen.getByTestId('quiz-results')).toHaveAttribute('data-score', '100'), WAIT);
    await syncNow();
    expect(serverAttempts()).toHaveLength(2);
    expect((await sync.quizzes.get(quiz.id))?.stats).toMatchObject({ attempts: 2, bestScore: 100 });
  });
});
