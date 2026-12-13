import crypto from 'node:crypto';
import type { Page, Request } from '@playwright/test';
import {
  test,
  expect as baseExpect,
  crashAndReopen,
  goOffline,
  goOnline,
  readDraft,
  readLocalStore,
  waitForDraft,
  waitForServiceWorker,
  waitForSynced,
  type ApiClient,
  type Db,
  type SeedQuestion,
  type TestUser,
} from './support/fixtures';

// The machine is shared with other suites and builds: every step waits for a
// real condition, with room for a slow moment. Nothing here measures speed.
test.describe.configure({ timeout: 240_000 });
const expect = baseExpect.configure({ timeout: 30_000 });

// ───────────────────────────── helpers ─────────────────────────────

const FIVE_QUESTIONS: SeedQuestion[] = [
  { question: 'Which gas do plants absorb?', options: ['Oxygen', 'Carbon dioxide', 'Nitrogen', 'Helium'], correctAnswer: 1 },
  { question: 'What is 7 × 8?', options: ['56', '54', '64', '48'], correctAnswer: 0 },
  { question: 'Which ocean is the largest?', options: ['Atlantic', 'Indian', 'Pacific', 'Arctic'], correctAnswer: 2 },
  { question: 'Who wrote Hamlet?', options: ['Dickens', 'Austen', 'Tolstoy', 'Shakespeare'], correctAnswer: 3 },
  { question: 'What is the boiling point of water at sea level?', options: ['100 °C', '90 °C', '80 °C', '120 °C'], correctAnswer: 0 },
];

const THREE_QUESTIONS: SeedQuestion[] = FIVE_QUESTIONS.slice(0, 3);

const FOUR_CARDS = [
  { question: 'Recovery card one?', answer: 'Answer one' },
  { question: 'Recovery card two?', answer: 'Answer two' },
  { question: 'Recovery card three?', answer: 'Answer three' },
  { question: 'Recovery card four?', answer: 'Answer four' },
];

/** The saved state of a quiz attempt (`quiz-take:<quizId>`). */
interface AttemptDraft {
  attemptId: string;
  status: 'in_progress' | 'finished';
  order: string[];
  index: number;
  answers: Record<string, number>;
  selection: number | null;
  elapsedMs: number;
  recorded: boolean;
}

/** The saved state of a study session (`flashcard-study:<deckId>`). */
interface StudyDraft {
  phase: 'idle' | 'studying' | 'complete';
  sessionId: string;
  queue: string[];
  index: number;
  side: 'front' | 'back';
  ratings: Array<{ cardId: string; quality: number }>;
}

/** The ways a student's place can be interrupted. */
type Interruption = 'crash' | 'reload' | 'close' | 'leave';

const INTERRUPTIONS: Array<{ how: Interruption; title: string }> = [
  { how: 'crash', title: 'the tab crashes' },
  { how: 'reload', title: 'the page is reloaded' },
  { how: 'close', title: 'the tab is closed and the address is opened in a new tab' },
  { how: 'leave', title: 'the student goes to another page and comes back' },
];

/**
 * Interrupts the page and comes back to the same address. A crash gives the
 * app no chance to do anything, so only what is already on the device's disk
 * can come back: `saved` says what to wait for first. The other three happen
 * at once — the app has to save on the way out by itself.
 */
async function interrupt<T>(page: Page, how: Interruption, draftKey: string, saved: (draft: T) => boolean): Promise<Page> {
  const url = page.url();
  const context = page.context();
  if (how === 'crash') {
    await waitForDraft<T>(page, draftKey, saved);
    return crashAndReopen(page);
  }
  if (how === 'reload') {
    await page.reload();
    return page;
  }
  if (how === 'leave') {
    await page.goto('/settings');
    await expect(page.getByTestId('save-status')).toBeVisible();
    await page.goto(url);
    return page;
  }
  // The student closes the tab (its unload handlers run, as with the tab's ×) …
  const closed = page.waitForEvent('close');
  await page.close({ runBeforeUnload: true });
  await closed;
  // … and opens the address again.
  const reopened = await context.newPage();
  await reopened.goto(url);
  return reopened;
}

const deckCard = (page: Page, deckId: string) => page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
const quizCard = (page: Page, quizId: string) => page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);
const selectedOptions = (page: Page) => page.locator('[data-testid="quiz-option"][data-state="selected"]');
const sidebarLink = (page: Page, name: string) => page.locator('aside').getByRole('link', { name, exact: true });

/** The quiz timer on screen, in seconds. */
async function timerSeconds(page: Page): Promise<number> {
  const [minutes, seconds] = (await page.getByTestId('quiz-timer').innerText()).trim().split(':').map(Number);
  return minutes * 60 + seconds;
}

/** Submits the option that is selected and moves on (finishing on the last question). */
async function submitAndContinue(page: Page): Promise<void> {
  await page.getByTestId('quiz-submit').click();
  const next = page.getByTestId('quiz-next');
  const finish = page.getByTestId('quiz-finish');
  await expect(next.or(finish)).toBeVisible();
  if (await finish.isVisible()) await finish.click();
  else await next.click();
}

async function answerQuestion(page: Page, option: number): Promise<void> {
  const choice = page.getByTestId('quiz-option').nth(option);
  await choice.click();
  await expect(choice).toHaveAttribute('data-state', 'selected');
  await submitAndContinue(page);
}

/** Answers every question from the one on screen up to and including the last, without clicking Finish. */
async function answerUpToFinish(page: Page, options: number[]): Promise<void> {
  for (const [index, option] of options.entries()) {
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', String(index));
    const choice = page.getByTestId('quiz-option').nth(option);
    await choice.click();
    await expect(choice).toHaveAttribute('data-state', 'selected');
    await page.getByTestId('quiz-submit').click();
    if (index < options.length - 1) await page.getByTestId('quiz-next').click();
  }
  await expect(page.getByTestId('quiz-finish')).toBeVisible();
}

/** Turns the card on screen over and rates it. */
async function flipAndRate(page: Page, quality: 0 | 1 | 3 | 5): Promise<void> {
  const card = page.getByTestId('study-card');
  await expect(card).toHaveAttribute('data-side', 'front');
  await page.getByTestId('study-flip').click();
  await expect(card).toHaveAttribute('data-side', 'back');
  await page.getByTestId(`study-rate-${quality}`).click();
}

interface StudyRecords {
  reviews: Array<{ card_id: string; quality: number }>;
  flashcardSessions: Array<{ content_id: string; questions_answered: number; correct_answers: number }>;
  quizAttempts: Array<{ id: string; quiz_id: string; score: number; total_questions: number; time_spent: number }>;
  quizSessions: number;
  xp: Array<{ source_type: string; source_id: string }>;
}

/** Everything the server recorded about this student's studying. */
async function studyRecords(db: Db, user: TestUser): Promise<StudyRecords> {
  const [reviews, flashcardSessions, quizAttempts, quizSessions, xp] = await Promise.all([
    db.query<{ card_id: string; quality: number }>('SELECT card_id, quality FROM flashcard_review_log WHERE user_id = $1::uuid ORDER BY reviewed_at', [user.id]),
    db.query<{ content_id: string; questions_answered: number; correct_answers: number }>(
      `SELECT content_id, questions_answered, correct_answers FROM user_study_sessions WHERE user_id = $1::uuid AND session_type = 'flashcard' ORDER BY created_at`,
      [user.id],
    ),
    db.query<{ id: string; quiz_id: string; score: number; total_questions: number; time_spent: number }>(
      'SELECT id, quiz_id, score::int AS score, total_questions, time_spent FROM quiz_attempts WHERE user_id = $1::uuid ORDER BY completed_at',
      [user.id],
    ),
    db.query<{ count: string }>(`SELECT count(*) FROM user_study_sessions WHERE user_id = $1::uuid AND session_type = 'quiz'`, [user.id]),
    db.query<{ source_type: string; source_id: string }>(
      `SELECT source_type, source_id FROM xp_transactions WHERE user_id = $1::uuid AND source_type IN ('flashcard', 'quiz', 'perfect_quiz') ORDER BY created_at`,
      [user.id],
    ),
  ]);
  return { reviews, flashcardSessions, quizAttempts, quizSessions: Number(quizSessions[0]?.count ?? 0), xp };
}

interface OutboxRow {
  seq: number;
  acked?: boolean;
  op: { opId: string; kind: string };
}

/** Changes this device has made and the server has not confirmed, oldest first. */
async function unsentOps(page: Page): Promise<OutboxRow['op'][]> {
  const outbox = (await readLocalStore<OutboxRow>(page, 'outbox')) ?? [];
  return outbox
    .filter((entry) => entry.acked !== true)
    .sort((a, b) => a.seq - b.seq)
    .map((entry) => entry.op);
}

/** A quiz with a category and a difficulty, as another device would have saved it. */
async function seedTaggedQuiz(client: ApiClient, title: string, category: string | null, difficulty: string | null): Promise<string> {
  const id = crypto.randomUUID();
  const [result] = await client.push([
    {
      kind: 'put',
      entity: 'quiz',
      id,
      patch: {
        title,
        description: null,
        questions: [{ id: crypto.randomUUID(), question: `${title}: 1 + 1 = ?`, options: ['1', '2', '3', '4'], correctAnswer: 1, explanation: '' }],
        tags: [],
        category,
        difficulty,
        sourceType: 'manual',
        createdAt: new Date().toISOString(),
      },
    },
  ]);
  expect(result.status).toBe('applied');
  return id;
}

// ───────────────────────────── a quiz in progress ─────────────────────────────

test.describe('a quiz in progress comes back exactly where it was', () => {
  for (const { how, title } of INTERRUPTIONS) {
    test(`question 3 of 5 with an option picked but not submitted — ${title}`, async ({ page, user, api, db, signInAs }) => {
      const quiz = await api(user).seedQuiz({ title: 'Recovery quiz', questions: FIVE_QUESTIONS });
      const draftKey = `quiz-take:${quiz.id}`;

      await signInAs(page, user, { route: `/quiz/${quiz.id}/take` });
      await expect(page.getByTestId('quiz-progress')).toHaveText('Question 1 of 5');
      await answerQuestion(page, 1); // right
      await answerQuestion(page, 3); // wrong
      await expect(page.getByTestId('quiz-progress')).toHaveText('Question 3 of 5');
      // Let the clock run, so "the timer was reset" would be visible.
      await expect.poll(() => timerSeconds(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
      await page.getByTestId('quiz-option').nth(2).click();
      await expect(selectedOptions(page)).toHaveCount(1);
      const shownBefore = await timerSeconds(page);
      const started = await waitForDraft<AttemptDraft>(page, draftKey, (draft) => draft.elapsedMs >= 2000);

      const reopened = await interrupt<AttemptDraft>(page, how, draftKey, (draft) => draft.index === 2 && draft.selection === 2);
      // After a crash only what was on disk can come back; otherwise everything that was on screen.
      const onDisk = await readDraft<AttemptDraft>(reopened, draftKey);
      const leastSeconds = how === 'crash' ? 2 : shownBefore;

      // Same question, same option picked and still not submitted.
      await expect(reopened.getByTestId('quiz-progress')).toHaveText('Question 3 of 5');
      await expect(reopened.getByTestId('quiz-question')).toHaveAttribute('data-question-id', quiz.questionIds[2]);
      await expect(reopened.getByTestId('quiz-question')).toContainText('Which ocean is the largest?');
      await expect(reopened.getByTestId('quiz-option').nth(2)).toHaveAttribute('data-state', 'selected');
      await expect(selectedOptions(reopened)).toHaveCount(1);
      await expect(reopened.getByTestId('quiz-submit')).toBeEnabled();
      await expect(reopened.getByTestId('quiz-explanation')).toHaveCount(0);
      // The clock went on from where it was.
      expect(await timerSeconds(reopened)).toBeGreaterThanOrEqual(leastSeconds);
      // The same attempt, with the earlier answers.
      expect(onDisk).toMatchObject({
        attemptId: started.attemptId,
        status: 'in_progress',
        order: quiz.questionIds,
        index: 2,
        selection: 2,
        answers: { [quiz.questionIds[0]]: 1, [quiz.questionIds[1]]: 3 },
      });
      expect(Object.keys(onDisk!.answers)).toHaveLength(2);
      expect(onDisk!.elapsedMs).toBeGreaterThanOrEqual(leastSeconds * 1000);

      // The earlier answers are still on their questions.
      await reopened.getByTestId('quiz-previous').click();
      await expect(reopened.getByTestId('quiz-progress')).toHaveText('Question 2 of 5');
      await expect(reopened.getByTestId('quiz-option').nth(3)).toHaveAttribute('data-state', 'incorrect');
      await reopened.getByTestId('quiz-previous').click();
      await expect(reopened.getByTestId('quiz-progress')).toHaveText('Question 1 of 5');
      await expect(reopened.getByTestId('quiz-option').nth(1)).toHaveAttribute('data-state', 'correct');
      await reopened.getByTestId('quiz-next').click();
      await reopened.getByTestId('quiz-next').click();
      await expect(reopened.getByTestId('quiz-progress')).toHaveText('Question 3 of 5');

      // Finish: right, right, right → 4 of 5.
      await answerQuestion(reopened, 2);
      await answerQuestion(reopened, 3);
      await answerQuestion(reopened, 0);
      await expect(reopened.getByTestId('quiz-results')).toHaveAttribute('data-score', '80');
      await expect(reopened.getByTestId('quiz-results-correct')).toHaveText('4/5');
      const rows = reopened.getByTestId('quiz-result-row');
      await expect(rows).toHaveCount(5);
      expect(await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-correct')))).toEqual(['true', 'false', 'true', 'true', 'true']);

      await waitForSynced(reopened);
      const records = await studyRecords(db, user);
      expect(records.quizAttempts).toHaveLength(1);
      expect(records.quizAttempts[0]).toMatchObject({ id: started.attemptId, quiz_id: quiz.id, score: 80, total_questions: 5 });
      expect(records.quizAttempts[0].time_spent).toBeGreaterThanOrEqual(leastSeconds);
      expect(records.quizSessions).toBe(1);
      expect(records.xp).toEqual([{ source_type: 'quiz', source_id: started.attemptId }]);
    });
  }
});

// ───────────────────────────── the results boundary ─────────────────────────────

test.describe('a crash around the end of a quiz records the attempt exactly once', () => {
  test('the tab crashes the instant Finish is clicked', async ({ page, user, api, db, signInAs }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Boundary quiz', questions: THREE_QUESTIONS });
    await signInAs(page, user, { route: `/quiz/${quiz.id}/take` });
    await answerUpToFinish(page, [1, 0, 0]); // right, right, wrong
    const before = await waitForDraft<AttemptDraft>(page, `quiz-take:${quiz.id}`, (draft) => Object.keys(draft.answers).length === 3);

    await page.getByTestId('quiz-finish').click();
    const reopened = await crashAndReopen(page);

    // The crash either beat the click's save — then the last question is back,
    // answered, with Finish — or the attempt was already finished.
    const results = reopened.getByTestId('quiz-results');
    const finish = reopened.getByTestId('quiz-finish');
    await expect(results.or(finish)).toBeVisible();
    if (await finish.isVisible()) {
      await expect(reopened.getByTestId('quiz-progress')).toHaveText('Question 3 of 3');
      await expect(reopened.getByTestId('quiz-option').nth(0)).toHaveAttribute('data-state', 'incorrect');
      await finish.click();
    }
    await expect(results).toHaveAttribute('data-score', '67');
    await expect(reopened.getByTestId('quiz-results-correct')).toHaveText('2/3');
    await expect(reopened.getByTestId('quiz-results-unsaved')).toHaveCount(0);

    await waitForSynced(reopened);
    const records = await studyRecords(db, user);
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ id: before.attemptId, quiz_id: quiz.id, score: 67, total_questions: 3 });
    expect(records.quizSessions).toBe(1);
    expect(records.xp).toEqual([{ source_type: 'quiz', source_id: before.attemptId }]);
    expect((await client.quizzes())[0].data.stats).toMatchObject({ attempts: 1, bestScore: 67 });
  });

  test('the tab crashes, is reloaded and is closed while the results are showing', async ({ page, context, user, api, db, signInAs }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Results quiz', questions: THREE_QUESTIONS });
    const draftKey = `quiz-take:${quiz.id}`;
    await signInAs(page, user, { route: `/quiz/${quiz.id}/take` });
    await answerUpToFinish(page, [1, 0, 2]); // all right
    await page.getByTestId('quiz-finish').click();
    await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '100');
    const finished = await waitForDraft<AttemptDraft>(page, draftKey, (draft) => draft.status === 'finished' && draft.recorded);

    let current = page;
    for (const how of ['crash', 'reload', 'close', 'crash'] as const) {
      current = await interrupt<AttemptDraft>(current, how, draftKey, (draft) => draft.status === 'finished' && draft.recorded);
      await expect(current.getByTestId('quiz-results'), `results after: ${how}`).toHaveAttribute('data-score', '100');
      await expect(current.getByTestId('quiz-results-correct')).toHaveText('3/3');
      await expect(current.getByTestId('quiz-result-row')).toHaveCount(3);
      await expect(current.getByTestId('quiz-results-unsaved')).toHaveCount(0);
      await waitForSynced(current);
    }
    expect(context.pages()).toHaveLength(1);

    const records = await studyRecords(db, user);
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ id: finished.attemptId, score: 100, total_questions: 3 });
    expect(records.quizSessions).toBe(1);
    // XP for the quiz once, and the perfect-score bonus once.
    expect(records.xp.map((entry) => entry.source_type).sort()).toEqual(['perfect_quiz', 'quiz']);
    expect((await client.quizzes())[0].data.stats).toMatchObject({ attempts: 1, bestScore: 100 });

    // Leaving the results ends that attempt: starting again is a new one.
    await current.getByTestId('quiz-results-back').click();
    await expect(quizCard(current, quiz.id).getByTestId('card-best-score')).toContainText('100');
    await quizCard(current, quiz.id).getByTestId('card-start').click();
    await expect(current.getByTestId('quiz-progress')).toHaveText('Question 1 of 3');
    await expect(selectedOptions(current)).toHaveCount(0);
    const next = await waitForDraft<AttemptDraft>(current, draftKey, (draft) => draft.status === 'in_progress');
    expect(next.attemptId).not.toBe(finished.attemptId);
    expect((await studyRecords(db, user)).quizAttempts).toHaveLength(1);
  });

  test('the server stored the attempt but the tab crashed before hearing back: sent again, counted once', async ({ page, context, user, api, db, signInAs, stack }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Lost reply quiz', questions: THREE_QUESTIONS });
    const draftKey = `quiz-take:${quiz.id}`;
    await signInAs(page, user, { route: `/quiz/${quiz.id}/take` });
    await answerUpToFinish(page, [1, 3, 2]); // right, wrong, right

    // The push carrying the attempt reaches the server; its answer never reaches the tab.
    let swallowed = 0;
    let resent = 0;
    await context.route(`${stack.apiBase}/sync/push`, async (route) => {
      const body = route.request().postDataJSON() as { ops?: Array<{ kind: string }> };
      const carriesAttempt = (body.ops ?? []).some((op) => op.kind === 'quiz_attempt');
      if (carriesAttempt && swallowed === 0) {
        swallowed += 1;
        await route.fetch().catch(() => null);
        return; // no reply: the request stays open until the tab dies
      }
      if (carriesAttempt) resent += 1;
      await route.continue();
    });

    await page.getByTestId('quiz-finish').click();
    await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '67');
    const finished = await waitForDraft<AttemptDraft>(page, draftKey, (draft) => draft.status === 'finished' && draft.recorded);
    await expect.poll(async () => (await studyRecords(db, user)).quizAttempts.length, { message: 'the attempt reached the server' }).toBe(1);
    expect((await unsentOps(page)).map((op) => op.kind), 'the device has not been told').toEqual(['quiz_attempt']);

    const reopened = await crashAndReopen(page);
    await expect(reopened.getByTestId('quiz-results')).toHaveAttribute('data-score', '67');
    await waitForSynced(reopened);
    expect(await unsentOps(reopened)).toEqual([]);
    expect(resent, 'the attempt was sent again after the crash').toBeGreaterThanOrEqual(1);

    const records = await studyRecords(db, user);
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ id: finished.attemptId, quiz_id: quiz.id, score: 67, total_questions: 3 });
    expect(records.quizSessions).toBe(1);
    expect(records.xp).toEqual([{ source_type: 'quiz', source_id: finished.attemptId }]);
    expect((await client.quizzes())[0].data.stats).toMatchObject({ attempts: 1, bestScore: 67 });
  });
});

// ───────────────────────────── flashcards in progress ─────────────────────────────

test.describe('a flashcard session comes back exactly where it was', () => {
  for (const { how, title } of INTERRUPTIONS) {
    test(`card 2 of 4 with the answer showing — ${title}`, async ({ page, user, api, db, signInAs }) => {
      const deck = await api(user).seedDeck({ name: 'Recovery deck', cards: FOUR_CARDS });
      const draftKey = `flashcard-study:${deck.id}`;

      await signInAs(page, user, { route: `/flashcards/${deck.id}/study` });
      await expect(page.getByTestId('study-progress')).toHaveAttribute('data-total', '4');
      await flipAndRate(page, 3);
      await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '2');
      await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'front');
      await page.getByTestId('study-flip').click();
      await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'back');
      await expect(page.getByTestId('study-answer')).toHaveText('Answer two');
      const started = await waitForDraft<StudyDraft>(page, draftKey, (draft) => draft.phase === 'studying');

      const reopened = await interrupt<StudyDraft>(page, how, draftKey, (draft) => draft.index === 1 && draft.side === 'back');

      // Same card, same side.
      await expect(reopened.getByTestId('study-progress')).toHaveAttribute('data-current', '2');
      await expect(reopened.getByTestId('study-progress')).toHaveAttribute('data-total', '4');
      await expect(reopened.getByTestId('study-card')).toHaveAttribute('data-card-id', deck.cardIds[1]);
      await expect(reopened.getByTestId('study-card')).toHaveAttribute('data-side', 'back');
      await expect(reopened.getByTestId('study-answer')).toHaveText('Answer two');
      // Same session, same queue, the first rating kept.
      expect(await readDraft<StudyDraft>(reopened, draftKey)).toMatchObject({
        phase: 'studying',
        sessionId: started.sessionId,
        queue: deck.cardIds,
        index: 1,
        side: 'back',
        ratings: [{ cardId: deck.cardIds[0], quality: 3 }],
      });

      // The answer is showing, so it can be rated straight away; the rest follow in the same order.
      await reopened.getByTestId('study-rate-5').click();
      for (const [index, quality] of ([3, 0] as const).entries()) {
        await expect(reopened.getByTestId('study-progress')).toHaveAttribute('data-current', String(3 + index));
        await expect(reopened.getByTestId('study-card')).toHaveAttribute('data-card-id', deck.cardIds[2 + index]);
        await flipAndRate(reopened, quality);
      }
      await expect(reopened.getByTestId('study-complete')).toBeVisible();
      await expect(reopened.getByTestId('study-result-reviewed')).toHaveText('4');

      await waitForSynced(reopened);
      const records = await studyRecords(db, user);
      // Every card rated once — the one from before the interruption too.
      expect(records.reviews).toEqual([
        { card_id: deck.cardIds[0], quality: 3 },
        { card_id: deck.cardIds[1], quality: 5 },
        { card_id: deck.cardIds[2], quality: 3 },
        { card_id: deck.cardIds[3], quality: 0 },
      ]);
      expect(records.flashcardSessions).toEqual([{ content_id: deck.id, questions_answered: 4, correct_answers: 3 }]);
      expect(records.xp.filter((entry) => entry.source_type === 'flashcard')).toHaveLength(1);
      // The finished session is not offered again.
      await expect.poll(() => readDraft(reopened, draftKey)).toBeUndefined();
    });
  }
});

// ───────────────────────────── half-typed text ─────────────────────────────

test.describe('half-typed text comes back, character for character', () => {
  test('the new-deck form after a crash and a reload', async ({ page, user, api, db, signInAs }) => {
    const client = api(user);
    await signInAs(page, user, { route: '/flashcards/create/manual' });
    await expect(page.getByTestId('deck-create-page')).toBeVisible();

    await page.getByTestId('deck-name-input').pressSequentially('Photosynthesis – week 3');
    await page.getByTestId('deck-category-select').selectOption('science');
    const first = page.getByTestId('create-row').nth(0);
    await first.getByTestId('card-question-input').pressSequentially('Where does it happen?');
    await first.getByTestId('card-answer-input').pressSequentially('In the chloroplasts');
    if ((await page.getByTestId('create-row').count()) < 2) await page.getByTestId('create-add-card').click();
    const second = page.getByTestId('create-row').nth(1);
    await second.getByTestId('card-question-input').pressSequentially('What does it prod');
    await waitForDraft(page, 'deck-create', (draft) => JSON.stringify(draft).includes('What does it prod'));

    let current = await crashAndReopen(page);
    const expectTyped = async (secondQuestion: string) => {
      await expect(current.getByTestId('deck-name-input')).toHaveValue('Photosynthesis – week 3');
      await expect(current.getByTestId('deck-category-select')).toHaveValue('science');
      await expect(current.getByTestId('create-row').nth(0).getByTestId('card-question-input')).toHaveValue('Where does it happen?');
      await expect(current.getByTestId('create-row').nth(0).getByTestId('card-answer-input')).toHaveValue('In the chloroplasts');
      await expect(current.getByTestId('create-row').nth(1).getByTestId('card-question-input')).toHaveValue(secondQuestion);
      await expect(current.getByTestId('create-row').nth(1).getByTestId('card-answer-input')).toHaveValue('');
    };
    await expectTyped('What does it prod');
    // Nothing was created by the crash.
    expect(await client.decks()).toEqual([]);

    // Typing goes on where it stopped; a reload in the middle of the word keeps every character.
    const question = current.getByTestId('create-row').nth(1).getByTestId('card-question-input');
    await question.click();
    await question.press('Control+End');
    await question.pressSequentially('uce?');
    await current.reload();
    await expectTyped('What does it produce?');

    // The tab is closed mid-answer.
    await current.getByTestId('create-row').nth(1).getByTestId('card-answer-input').pressSequentially('Glucose and ox');
    const closed = current.waitForEvent('close');
    await current.close({ runBeforeUnload: true });
    await closed;
    current = await current.context().newPage();
    await current.goto('/flashcards/create/manual');
    const secondAnswer = current.getByTestId('create-row').nth(1).getByTestId('card-answer-input');
    await expect(secondAnswer).toHaveValue('Glucose and ox');
    await secondAnswer.click();
    await secondAnswer.press('Control+End');
    await secondAnswer.pressSequentially('ygen');
    await expect(secondAnswer).toHaveValue('Glucose and oxygen');

    await current.getByTestId('create-deck-save').click();
    await expect(current).toHaveURL(/\/flashcards$/);
    await waitForSynced(current);

    const decks = await client.decks();
    expect(decks).toHaveLength(1);
    expect(decks[0]).toMatchObject({ name: 'Photosynthesis – week 3' });
    expect(decks[0].data.category).toBe('science');
    expect(decks[0].cards.map(({ question: q, answer }) => ({ question: q, answer }))).toEqual([
      { question: 'Where does it happen?', answer: 'In the chloroplasts' },
      { question: 'What does it produce?', answer: 'Glucose and oxygen' },
    ]);
    expect(await db.query('SELECT id FROM flashcard_decks WHERE user_id = $1::uuid', [user.id])).toHaveLength(1);

    // The saved form is not offered again.
    await current.goto('/flashcards/create/manual');
    await expect(current.getByTestId('deck-create-page')).toBeVisible();
    await expect(current.getByTestId('deck-name-input')).toHaveValue('');
    await expect(current.getByTestId('create-row').nth(0).getByTestId('card-question-input')).toHaveValue('');
  });

  test('the new-quiz form after a crash and a reload', async ({ page, user, api, db, signInAs }) => {
    const client = api(user);
    await signInAs(page, user, { route: '/quiz/create/manual' });
    await expect(page.getByTestId('quiz-create-page')).toBeVisible();

    await page.getByTestId('quiz-title-input').pressSequentially('Cell division check');
    await page.getByTestId('quiz-description-input').pressSequentially('Before Friday');
    await page.getByTestId('quiz-difficulty-select').selectOption('hard');
    const row = page.getByTestId('edit-row').first();
    await row.getByTestId('question-text-input').pressSequentially('How many phases has mitosis?');
    const options = ['Two', 'Four', 'Six'];
    for (const [index, option] of options.entries()) {
      if ((await row.getByTestId('option-row').count()) <= index) await row.getByTestId('option-add').click();
      await row.getByTestId('option-row').nth(index).getByTestId('option-input').pressSequentially(option);
    }
    await row.getByTestId('option-row').nth(1).getByTestId('option-correct').check();
    await row.getByTestId('question-explanation-input').pressSequentially('Prophase, metaphase, anaph');
    await waitForDraft(page, 'quiz-create', (draft) => JSON.stringify(draft).includes('Prophase, metaphase, anaph'));

    const reopened = await crashAndReopen(page);
    const reopenedRow = reopened.getByTestId('edit-row').first();
    const expectTyped = async (explanation: string) => {
      await expect(reopened.getByTestId('quiz-title-input')).toHaveValue('Cell division check');
      await expect(reopened.getByTestId('quiz-description-input')).toHaveValue('Before Friday');
      await expect(reopened.getByTestId('quiz-difficulty-select')).toHaveValue('hard');
      await expect(reopenedRow.getByTestId('question-text-input')).toHaveValue('How many phases has mitosis?');
      for (const [index, option] of options.entries()) {
        await expect(reopenedRow.getByTestId('option-row').nth(index).getByTestId('option-input')).toHaveValue(option);
      }
      await expect(reopenedRow.getByTestId('option-row').nth(1).getByTestId('option-correct')).toBeChecked();
      await expect(reopenedRow.getByTestId('question-explanation-input')).toHaveValue(explanation);
    };
    await expectTyped('Prophase, metaphase, anaph');
    expect(await client.quizzes()).toEqual([]);

    const explanation = reopenedRow.getByTestId('question-explanation-input');
    await explanation.click();
    await explanation.press('Control+End');
    await explanation.pressSequentially('ase, telophase');
    await reopened.reload();
    await expectTyped('Prophase, metaphase, anaphase, telophase');

    await reopened.getByTestId('create-quiz-save').click();
    await expect(reopened).toHaveURL(/\/quizzes$/);
    await waitForSynced(reopened);

    const quizzes = await client.quizzes();
    expect(quizzes).toHaveLength(1);
    expect(quizzes[0]).toMatchObject({ title: 'Cell division check' });
    expect(quizzes[0].data).toMatchObject({ description: 'Before Friday', difficulty: 'hard' });
    expect(quizzes[0].questions).toHaveLength(1);
    expect(quizzes[0].questions[0]).toMatchObject({
      question: 'How many phases has mitosis?',
      correctAnswer: 1,
      explanation: 'Prophase, metaphase, anaphase, telophase',
    });
    expect(quizzes[0].questions[0].options.slice(0, 3)).toEqual(options);
    expect(await db.query('SELECT id FROM quizzes WHERE user_id = $1::uuid', [user.id])).toHaveLength(1);

    await reopened.goto('/quiz/create/manual');
    await expect(reopened.getByTestId('quiz-create-page')).toBeVisible();
    await expect(reopened.getByTestId('quiz-title-input')).toHaveValue('');
  });

  test('a card being edited: the text is back after a crash and a reload, and Undo still works', async ({ page, user, api, signInAs }) => {
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Editing deck',
      cards: [
        { question: 'What is an enzyme?', answer: 'A protein' },
        { question: 'What is a substrate?', answer: 'What an enzyme acts on' },
      ],
    });
    const draftKey = `deck-edit:${deck.id}`;
    await signInAs(page, user, { route: `/flashcards/${deck.id}/edit` });
    await expect(page.getByTestId('edit-row')).toHaveCount(2);

    // One finished edit, so there is history to undo into …
    const name = page.getByTestId('deck-name-input');
    await name.click();
    await name.press('Control+End');
    await name.pressSequentially(' (unit 2)');
    await name.blur();
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    // … and one in the middle of a sentence.
    const answer = page.getByTestId('edit-row').nth(0).getByTestId('card-answer-input');
    await answer.click();
    await answer.press('Control+End');
    await answer.pressSequentially(' that speeds up a reac');
    await waitForDraft(page, draftKey, (draft) => JSON.stringify(draft).includes('A protein that speeds up a reac'));

    const reopened = await crashAndReopen(page);
    const reopenedAnswer = reopened.getByTestId('edit-row').nth(0).getByTestId('card-answer-input');
    await expect(reopenedAnswer).toHaveValue('A protein that speeds up a reac');
    await expect(reopened.getByTestId('deck-name-input')).toHaveValue('Editing deck (unit 2)');
    await expect(reopened.getByTestId('edit-row').nth(1).getByTestId('card-answer-input')).toHaveValue('What an enzyme acts on');

    // Keep typing, then reload in the middle of it.
    await reopenedAnswer.click();
    await reopenedAnswer.press('Control+End');
    await reopenedAnswer.pressSequentially('tion');
    await reopened.reload();
    await expect(reopenedAnswer).toHaveValue('A protein that speeds up a reaction');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    const cardOnServer = async () => (await client.decks())[0].cards.find((card) => card.id === deck.cardIds[0])!.answer;
    expect(await cardOnServer()).toBe('A protein that speeds up a reaction');

    // Undo walks back through what was typed before the reload and before the crash …
    await expect(reopened.getByTestId('edit-undo')).toBeEnabled();
    await expect
      .poll(async () => {
        if ((await reopenedAnswer.inputValue()) !== 'A protein') await reopened.getByTestId('edit-undo').click();
        return reopenedAnswer.inputValue();
      })
      .toBe('A protein');
    await expect(reopened.getByTestId('deck-name-input')).toHaveValue('Editing deck (unit 2)');
    // … then the rename from before the crash.
    await reopened.getByTestId('edit-undo').click();
    await expect(reopened.getByTestId('deck-name-input')).toHaveValue('Editing deck');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    expect(await cardOnServer()).toBe('A protein');
    expect((await client.decks())[0].name).toBe('Editing deck');

    // Redo brings it all back.
    await expect
      .poll(async () => {
        if (await reopened.getByTestId('edit-redo').isEnabled()) await reopened.getByTestId('edit-redo').click();
        return reopenedAnswer.inputValue();
      })
      .toBe('A protein that speeds up a reaction');
    await expect(reopened.getByTestId('deck-name-input')).toHaveValue('Editing deck (unit 2)');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    const [stored] = await client.decks();
    expect(stored.name).toBe('Editing deck (unit 2)');
    expect(stored.cards.map((card) => card.answer)).toEqual(['A protein that speeds up a reaction', 'What an enzyme acts on']);
  });

  test('a quiz question being edited: the text is back after a crash and a reload, and Undo still works', async ({ page, user, api, signInAs }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Editing quiz', questions: THREE_QUESTIONS });
    const draftKey = `quiz-edit:${quiz.id}`;
    await signInAs(page, user, { route: `/quiz/${quiz.id}/edit` });
    await expect(page.getByTestId('edit-row')).toHaveCount(3);

    const title = page.getByTestId('quiz-title-input');
    await title.click();
    await title.press('Control+End');
    await title.pressSequentially(' v2');
    await title.blur();
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');

    const question = page.getByTestId('edit-row').nth(0).getByTestId('question-text-input');
    await question.click();
    await question.press('Control+End');
    await question.pressSequentially(' (think of photosyn');
    await waitForDraft(page, draftKey, (draft) => JSON.stringify(draft).includes('Which gas do plants absorb? (think of photosyn'));

    const reopened = await crashAndReopen(page);
    const reopenedQuestion = reopened.getByTestId('edit-row').nth(0).getByTestId('question-text-input');
    await expect(reopenedQuestion).toHaveValue('Which gas do plants absorb? (think of photosyn');
    await expect(reopened.getByTestId('quiz-title-input')).toHaveValue('Editing quiz v2');

    await reopenedQuestion.click();
    await reopenedQuestion.press('Control+End');
    await reopenedQuestion.pressSequentially('thesis)');
    await reopened.reload();
    await expect(reopenedQuestion).toHaveValue('Which gas do plants absorb? (think of photosynthesis)');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    const onServer = async () => {
      const [stored] = await client.quizzes();
      return { title: stored.title, first: stored.questions[0].question };
    };
    expect(await onServer()).toEqual({ title: 'Editing quiz v2', first: 'Which gas do plants absorb? (think of photosynthesis)' });

    await expect(reopened.getByTestId('edit-undo')).toBeEnabled();
    await expect
      .poll(async () => {
        if ((await reopenedQuestion.inputValue()) !== 'Which gas do plants absorb?') await reopened.getByTestId('edit-undo').click();
        return reopenedQuestion.inputValue();
      })
      .toBe('Which gas do plants absorb?');
    await expect(reopened.getByTestId('quiz-title-input')).toHaveValue('Editing quiz v2');
    await reopened.getByTestId('edit-undo').click();
    await expect(reopened.getByTestId('quiz-title-input')).toHaveValue('Editing quiz');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    expect(await onServer()).toEqual({ title: 'Editing quiz', first: 'Which gas do plants absorb?' });

    await expect
      .poll(async () => {
        if (await reopened.getByTestId('edit-redo').isEnabled()) await reopened.getByTestId('edit-redo').click();
        return reopenedQuestion.inputValue();
      })
      .toBe('Which gas do plants absorb? (think of photosynthesis)');
    await expect(reopened.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(reopened);
    expect(await onServer()).toEqual({ title: 'Editing quiz v2', first: 'Which gas do plants absorb? (think of photosynthesis)' });
    // The other questions were not touched.
    expect((await client.quizzes())[0].questions.map((entry) => entry.id)).toEqual(quiz.questionIds);
  });
});

// ───────────────────────────── filters ─────────────────────────────

test.describe('search, filters and the chosen view are kept', () => {
  test('Flashcards: search text, category, tag and list view survive a reload, a crash and a closed tab', async ({ page, user, api, signInAs }) => {
    const client = api(user);
    const wanted = await client.seedDeck({ name: 'Cell biology', category: 'science', tags: ['exam'] });
    const sameCategory = await client.seedDeck({ name: 'Cell chemistry', category: 'science', tags: ['homework'] });
    const other = await client.seedDeck({ name: 'Cell phones in history', category: 'history', tags: ['exam'] });
    await client.seedDeck({ name: 'Organic chemistry', category: 'science', tags: ['exam'] });

    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.getByTestId('deck-card')).toHaveCount(4);
    await expect(page.getByTestId('deck-list')).toHaveAttribute('data-view', 'grid');

    await page.getByTestId('deck-search').pressSequentially('cell');
    await expect(page.getByTestId('deck-card')).toHaveCount(3);
    await page.getByTestId('deck-filter-category').selectOption('science');
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await page.getByTestId('deck-filter-tag').selectOption('exam');
    await page.getByTestId('view-list').click();

    const expectFiltered = async (current: Page, step: string) => {
      await expect(current.getByTestId('deck-search'), step).toHaveValue('cell');
      await expect(current.getByTestId('deck-filter-category'), step).toHaveValue('science');
      await expect(current.getByTestId('deck-filter-tag'), step).toHaveValue('exam');
      await expect(current.getByTestId('view-list'), step).toHaveAttribute('aria-pressed', 'true');
      await expect(current.getByTestId('view-grid'), step).toHaveAttribute('aria-pressed', 'false');
      await expect(current.getByTestId('deck-list'), step).toHaveAttribute('data-view', 'list');
      await expect(current.getByTestId('deck-card'), step).toHaveCount(1);
      await expect(deckCard(current, wanted.id), step).toBeVisible();
      await expect(deckCard(current, sameCategory.id), step).toHaveCount(0);
      await expect(deckCard(current, other.id), step).toHaveCount(0);
    };
    await expectFiltered(page, 'as set');

    let current = page;
    for (const how of ['reload', 'crash', 'close', 'leave'] as const) {
      current = await interrupt<{ search: string; view: string; category: string; tag: string }>(
        current,
        how,
        'filters:flashcards',
        (draft) => draft.search === 'cell' && draft.view === 'list' && draft.category === 'science' && draft.tag === 'exam',
      );
      await expectFiltered(current, `after: ${how}`);
    }

    // Coming back through the app's own navigation keeps them too.
    await sidebarLink(current, 'Quizzes').click();
    await expect(current.getByTestId('quizzes-page')).toBeVisible();
    await sidebarLink(current, 'Flashcards').click();
    await expectFiltered(current, 'after the sidebar');
    expect(await readDraft(current, 'filters:flashcards')).toEqual({ search: 'cell', view: 'list', category: 'science', tag: 'exam' });

    // Filters are how the list is shown, not a change to the decks.
    expect((await client.decks()).map((deck) => deck.name).sort()).toEqual(['Cell biology', 'Cell chemistry', 'Cell phones in history', 'Organic chemistry']);
  });

  test('Quizzes: search text, category, difficulty and list view survive a reload, a crash and a closed tab', async ({ page, user, api, signInAs }) => {
    const client = api(user);
    const wanted = await seedTaggedQuiz(client, 'Cell structure', 'science', 'hard');
    const easier = await seedTaggedQuiz(client, 'Cell basics', 'science', 'easy');
    const otherCategory = await seedTaggedQuiz(client, 'Cell towers', 'history', 'hard');
    await seedTaggedQuiz(client, 'Thermodynamics', 'science', 'hard');

    await signInAs(page, user, { route: '/quizzes' });
    await expect(page.getByTestId('quiz-card')).toHaveCount(4);
    await expect(page.getByTestId('quiz-list')).toHaveAttribute('data-view', 'grid');

    await page.getByTestId('quiz-search').pressSequentially('cell');
    await expect(page.getByTestId('quiz-card')).toHaveCount(3);
    await page.getByTestId('quiz-filter-category').selectOption('science');
    await expect(page.getByTestId('quiz-card')).toHaveCount(2);
    await page.getByTestId('quiz-filter-difficulty').selectOption('hard');
    await page.getByTestId('quiz-view-list').click();

    const expectFiltered = async (current: Page, step: string) => {
      await expect(current.getByTestId('quiz-search'), step).toHaveValue('cell');
      await expect(current.getByTestId('quiz-filter-category'), step).toHaveValue('science');
      await expect(current.getByTestId('quiz-filter-difficulty'), step).toHaveValue('hard');
      await expect(current.getByTestId('quiz-view-list'), step).toHaveAttribute('aria-pressed', 'true');
      await expect(current.getByTestId('quiz-view-grid'), step).toHaveAttribute('aria-pressed', 'false');
      await expect(current.getByTestId('quiz-list'), step).toHaveAttribute('data-view', 'list');
      await expect(current.getByTestId('quiz-card'), step).toHaveCount(1);
      await expect(quizCard(current, wanted), step).toBeVisible();
      await expect(quizCard(current, easier), step).toHaveCount(0);
      await expect(quizCard(current, otherCategory), step).toHaveCount(0);
    };
    await expectFiltered(page, 'as set');

    let current = page;
    for (const how of ['reload', 'crash', 'close', 'leave'] as const) {
      current = await interrupt<{ search: string; viewMode: string; category: string; difficulty: string }>(
        current,
        how,
        'filters:quizzes',
        (draft) => draft.search === 'cell' && draft.viewMode === 'list' && draft.category === 'science' && draft.difficulty === 'hard',
      );
      await expectFiltered(current, `after: ${how}`);
    }

    await sidebarLink(current, 'Flashcards').click();
    await expect(current.getByTestId('flashcards-page')).toBeVisible();
    await sidebarLink(current, 'Quizzes').click();
    await expectFiltered(current, 'after the sidebar');
    expect(await readDraft(current, 'filters:quizzes')).toEqual({ search: 'cell', viewMode: 'list', category: 'science', difficulty: 'hard' });
    expect((await client.quizzes()).map((quiz) => quiz.title).sort()).toEqual(['Cell basics', 'Cell structure', 'Cell towers', 'Thermodynamics']);
  });
});

// ───────────────────────────── Tutor ─────────────────────────────

test.describe('the Tutor composer', () => {
  test('a half-typed message is back after a reload, a crash and a closed tab, and is never sent by itself', async ({ page, context, user, db, signInAs, stack }) => {
    const sent: string[] = [];
    const watch = (request: Request) => {
      if (request.url().startsWith(stack.apiUrl) && request.method() !== 'GET' && /\/(chat|ai|tutor)\b/.test(request.url())) sent.push(`${request.method()} ${request.url()}`);
    };
    context.on('request', watch);

    await signInAs(page, user, { route: '/chat' });
    const typed = 'Can you explain why the mitochond';
    await expect(page.getByTestId('tutor-input')).toBeEnabled();
    await expect(page.getByTestId('tutor-input')).toHaveValue('');
    await page.getByTestId('tutor-input').pressSequentially(typed);

    let current = page;
    for (const how of ['reload', 'crash', 'close', 'leave'] as const) {
      current = await interrupt<string>(current, how, 'tutor-draft:new', (draft) => draft === typed);
      await expect(current.getByTestId('tutor-input'), `after: ${how}`).toHaveValue(typed);
      await expect(current.getByTestId('tutor-send'), `after: ${how}`).toBeEnabled();
      await expect(current.getByTestId('tutor-empty'), `after: ${how}`).toBeVisible();
    }

    // Through the app's own navigation too, and typing goes on from the end.
    await sidebarLink(current, 'Home').click();
    await expect(current.getByTestId('dashboard-page')).toBeVisible();
    await sidebarLink(current, 'Tutor').click();
    await expect(current.getByTestId('tutor-input')).toHaveValue(typed);
    await current.getByTestId('tutor-input').click();
    await current.getByTestId('tutor-input').press('Control+End');
    await current.getByTestId('tutor-input').pressSequentially('ria make ATP?');
    await current.reload();
    await expect(current.getByTestId('tutor-input')).toHaveValue(`${typed}ria make ATP?`);

    // Clearing the composer clears the saved text as well.
    await current.getByTestId('tutor-input').fill('');
    await expect.poll(() => readDraft(current, 'tutor-draft:new')).toBeUndefined();
    await current.reload();
    await expect(current.getByTestId('tutor-input')).toBeEnabled();
    await expect(current.getByTestId('tutor-input')).toHaveValue('');

    context.off('request', watch);
    expect(sent, 'a draft is never sent to the Tutor').toEqual([]);
    expect(await db.query('SELECT id FROM chat_conversations WHERE user_id = $1::uuid', [user.id])).toEqual([]);
  });
});

// ───────────────────────────── moving around the app ─────────────────────────────

test.describe('moving around the app', () => {
  test('leaving a quiz and a study session through the sidebar keeps the place; "Continue where you left off" resumes them', async ({ page, user, api, db, signInAs }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Sidebar quiz', questions: THREE_QUESTIONS });
    const deck = await client.seedDeck({ name: 'Sidebar deck', cards: FOUR_CARDS.slice(0, 3) });

    await signInAs(page, user, { route: '/dashboard' });
    await expect(page.getByTestId('continue-empty')).toBeVisible();

    // ── a quiz: question 2 of 3, an option picked ──
    await sidebarLink(page, 'Quizzes').click();
    await quizCard(page, quiz.id).getByTestId('card-start').click();
    await answerQuestion(page, 1);
    await expect(page.getByTestId('quiz-progress')).toHaveText('Question 2 of 3');
    await page.getByTestId('quiz-option').nth(3).click();
    await expect(page.getByTestId('quiz-option').nth(3)).toHaveAttribute('data-state', 'selected');
    const attempt = await waitForDraft<AttemptDraft>(page, `quiz-take:${quiz.id}`, (draft) => draft.index === 1);

    await sidebarLink(page, 'Home').click();
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    const continueQuiz = page.locator('[data-testid="continue-item"][data-kind="quiz"]');
    await expect(continueQuiz).toHaveCount(1);
    await expect(continueQuiz).toContainText('Sidebar quiz');
    await expect(continueQuiz).toContainText('Quiz · Question 2 of 3');

    await continueQuiz.click();
    await expect(page).toHaveURL(new RegExp(`/quiz/${quiz.id}/take$`));
    await expect(page.getByTestId('quiz-progress')).toHaveText('Question 2 of 3');
    await expect(page.getByTestId('quiz-option').nth(3)).toHaveAttribute('data-state', 'selected');
    await expect(selectedOptions(page)).toHaveCount(1);

    // Away again, and back through the quiz list this time.
    await sidebarLink(page, 'Quizzes').click();
    await quizCard(page, quiz.id).getByTestId('card-start').click();
    await expect(page.getByTestId('quiz-progress')).toHaveText('Question 2 of 3');
    await expect(page.getByTestId('quiz-option').nth(3)).toHaveAttribute('data-state', 'selected');
    expect((await readDraft<AttemptDraft>(page, `quiz-take:${quiz.id}`))?.attemptId).toBe(attempt.attemptId);

    // ── a study session: card 2 of 3, answer showing ──
    await sidebarLink(page, 'Flashcards').click();
    await deckCard(page, deck.id).getByTestId('card-start').click();
    await flipAndRate(page, 5);
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '2');
    await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'front');
    await page.getByTestId('study-flip').click();
    await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'back');

    await sidebarLink(page, 'Home').click();
    const continueCards = page.locator('[data-testid="continue-item"][data-kind="flashcards"]');
    await expect(continueCards).toHaveCount(1);
    await expect(continueCards).toContainText('Sidebar deck');
    await expect(continueCards).toContainText('Flashcards · Card 2 of 3');
    await expect(continueQuiz).toHaveCount(1);

    // The dashboard still offers both after a reload.
    await page.reload();
    await expect(continueCards).toContainText('Flashcards · Card 2 of 3');
    await expect(continueQuiz).toContainText('Quiz · Question 2 of 3');

    await continueCards.click();
    await expect(page).toHaveURL(new RegExp(`/flashcards/${deck.id}/study$`));
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '2');
    await expect(page.getByTestId('study-card')).toHaveAttribute('data-card-id', deck.cardIds[1]);
    await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'back');

    // Finish both; nothing is left to continue, and each was recorded once.
    await page.getByTestId('study-rate-3').click();
    await flipAndRate(page, 3);
    await expect(page.getByTestId('study-complete')).toBeVisible();
    await sidebarLink(page, 'Home').click();
    await expect(continueCards).toHaveCount(0);
    await continueQuiz.click();
    await submitAndContinue(page);
    await answerQuestion(page, 2);
    await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '67');
    await sidebarLink(page, 'Home').click();
    await expect(page.getByTestId('continue-empty')).toBeVisible();

    await waitForSynced(page);
    const records = await studyRecords(db, user);
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ id: attempt.attemptId, score: 67, total_questions: 3 });
    expect(records.reviews.map((review) => review.card_id)).toEqual(deck.cardIds);
    expect(records.flashcardSessions).toEqual([{ content_id: deck.id, questions_answered: 3, correct_answers: 3 }]);
    expect(records.xp.map((entry) => entry.source_type).sort()).toEqual(['flashcard', 'quiz']);
  });
});

// ───────────────────────────── a crash with no connection ─────────────────────────────

test.describe('a crash while offline', () => {
  test('unsent reviews, a rename and a half-finished session survive the crash and are sent after reconnecting', async ({ page, context, user, api, db, signInAs }) => {
    const client = api(user);
    const deck = await client.seedDeck({ name: 'Offline crash deck', cards: FOUR_CARDS.slice(0, 3) });
    const draftKey = `flashcard-study:${deck.id}`;

    await signInAs(page, user, { route: '/flashcards' });
    await expect(deckCard(page, deck.id)).toBeVisible();
    await waitForServiceWorker(page);
    await goOffline(context);

    // A rename …
    await deckCard(page, deck.id).getByTestId('card-edit').click();
    await page.getByTestId('deck-name-input').fill('Offline crash deck (renamed)');
    await page.getByTestId('deck-name-input').blur();
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await page.getByTestId('edit-done').click();
    // … and two of three cards studied.
    await deckCard(page, deck.id).getByTestId('card-start').click();
    await flipAndRate(page, 3);
    await flipAndRate(page, 0);
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '3');
    await page.getByTestId('study-flip').click();
    await expect(page.getByTestId('study-card')).toHaveAttribute('data-side', 'back');
    await waitForDraft<StudyDraft>(page, draftKey, (draft) => draft.index === 2 && draft.side === 'back');
    const unsent = await unsentOps(page);
    expect(unsent.map((op) => op.kind)).toEqual(['patch', 'review', 'review']);

    // The tab dies with no connection; the address is opened again, still offline.
    const reopened = await crashAndReopen(page);
    await expect(reopened.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    await expect(reopened.getByTestId('study-progress')).toHaveAttribute('data-current', '3');
    await expect(reopened.getByTestId('study-card')).toHaveAttribute('data-card-id', deck.cardIds[2]);
    await expect(reopened.getByTestId('study-card')).toHaveAttribute('data-side', 'back');
    expect(await unsentOps(reopened), 'the same unsent changes, in the same order').toEqual(unsent);
    expect(await studyRecords(db, user)).toMatchObject({ reviews: [], flashcardSessions: [], xp: [] });
    expect((await client.decks())[0].name).toBe('Offline crash deck');

    await reopened.getByTestId('study-rate-5').click();
    await expect(reopened.getByTestId('study-complete')).toBeVisible();
    await reopened.getByTestId('study-back').click();
    await expect(deckCard(reopened, deck.id).getByTestId('deck-name')).toHaveText('Offline crash deck (renamed)');
    await expect(deckCard(reopened, deck.id).getByTestId('deck-due')).toHaveText('All caught up');

    // A second crash, with the finished session still unsent.
    const again = await crashAndReopen(reopened);
    await expect(deckCard(again, deck.id).getByTestId('deck-name')).toHaveText('Offline crash deck (renamed)');
    await expect(deckCard(again, deck.id).getByTestId('deck-due')).toHaveText('All caught up');
    expect((await unsentOps(again)).map((op) => op.kind)).toEqual(['patch', 'review', 'review', 'review', 'flashcard_session']);

    await goOnline(context);
    await waitForSynced(again);
    await expect(again.getByTestId('save-status')).toContainText('All changes saved');
    expect(await unsentOps(again)).toEqual([]);

    const records = await studyRecords(db, user);
    expect(records.reviews).toEqual([
      { card_id: deck.cardIds[0], quality: 3 },
      { card_id: deck.cardIds[1], quality: 0 },
      { card_id: deck.cardIds[2], quality: 5 },
    ]);
    expect(records.flashcardSessions).toEqual([{ content_id: deck.id, questions_answered: 3, correct_answers: 2 }]);
    expect(records.xp.filter((entry) => entry.source_type === 'flashcard')).toHaveLength(1);
    const [stored] = await client.decks();
    expect(stored.name).toBe('Offline crash deck (renamed)');
    expect(stored.cards.every((card) => card.data.lastReviewed !== null)).toBe(true);
  });
});
