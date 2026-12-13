import crypto from 'node:crypto';
import type { BrowserContext, Page, Request } from '@playwright/test';
import {
  test,
  expect as baseExpect,
  deadNetwork,
  goOffline,
  goOnline,
  readLocalStore,
  waitForServiceWorker,
  waitForSynced,
  type ApiClient,
  type Db,
  type SeedQuestion,
  type StackInfo,
  type SyncOpInput,
  type TestUser,
} from './support/fixtures';

// The machine is shared with other suites and builds: every step waits for a
// real condition, with room for a slow moment. Nothing here measures speed.
test.describe.configure({ timeout: 240_000 });
const expect = baseExpect.configure({ timeout: 30_000 });

// ───────────────────────────── helpers ─────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every toast the app shows in this browser context from now on, in order.
 * Toasts disappear after a few seconds, so looking for one at the end of a
 * test proves nothing; this list keeps them all, across reloads.
 */
async function recordToasts(context: BrowserContext): Promise<string[]> {
  const seen: string[] = [];
  await context.exposeBinding('__e2eToast', (_source, text: string) => {
    seen.push(text);
  });
  const install = () => {
    const scope = window as unknown as { __e2eToast?: (text: string) => void; __e2eToastWatch?: boolean };
    if (scope.__e2eToastWatch) return;
    scope.__e2eToastWatch = true;
    const told = new WeakSet<Element>();
    const scan = () => {
      document.querySelectorAll('#_rht_toaster [role="status"]').forEach((toast) => {
        const text = (toast.textContent ?? '').trim();
        if (!text || told.has(toast)) return;
        told.add(toast);
        scope.__e2eToast?.(text);
      });
    };
    new MutationObserver(scan).observe(document, { childList: true, subtree: true, characterData: true });
    scan();
  };
  await context.addInitScript(install);
  for (const page of context.pages()) await page.evaluate(install).catch(() => {});
  return seen;
}

interface ScheduledCard {
  question: string;
  answer: string;
  /** Days until the card is due; negative = overdue; null = never reviewed (due at once). */
  dueInDays: number | null;
}

/** A deck whose cards already have review schedules, as after earlier study on another device. */
async function seedScheduledDeck(client: ApiClient, name: string, cards: ScheduledCard[]): Promise<{ id: string; cardIds: string[] }> {
  const id = crypto.randomUUID();
  const cardIds = cards.map(() => crypto.randomUUID());
  const now = Date.now();
  const created = new Date(now - 30 * DAY_MS).toISOString();
  const ops: SyncOpInput[] = [
    { kind: 'put', entity: 'deck', id, patch: { name, category: null, tags: [], language: null, fileId: null, fileName: null, createdAt: created } },
    ...cards.map((card, index) => ({
      kind: 'put',
      entity: 'card',
      id: cardIds[index],
      patch: {
        deckId: id,
        question: card.question,
        answer: card.answer,
        citation: null,
        position: index + 1,
        createdAt: created,
        easeFactor: card.dueInDays === null ? 2.5 : 2.6,
        interval: card.dueInDays === null ? 1 : 6,
        repetitions: card.dueInDays === null ? 0 : 2,
        nextDue: card.dueInDays === null ? created : new Date(now + card.dueInDays * DAY_MS).toISOString(),
        lastReviewed: card.dueInDays === null ? null : new Date(now - 3 * DAY_MS).toISOString(),
      },
    })),
  ];
  const results = await client.push(ops);
  expect(results.map((result) => result.status)).toEqual(ops.map(() => 'applied'));
  return { id, cardIds };
}

const THREE_QUESTIONS: SeedQuestion[] = [
  { question: 'Which planet is known as the red planet?', options: ['Venus', 'Mars', 'Jupiter', 'Saturn'], correctAnswer: 1 },
  { question: 'What is the chemical symbol of water?', options: ['H2O', 'CO2', 'NaCl', 'O2'], correctAnswer: 0 },
  { question: 'How many continents are there?', options: ['Five', 'Six', 'Seven', 'Eight'], correctAnswer: 2 },
];

const deckCard = (page: Page, deckId: string) => page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
const quizCard = (page: Page, quizId: string) => page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);

/** Reloads with no connection and checks the page really came from the service worker. */
async function reloadOffline(page: Page): Promise<void> {
  const response = await page.reload();
  expect(response?.fromServiceWorker(), 'the reload is answered by the service worker').toBe(true);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
}

/** Opens a route with no connection (a full page load answered by the service worker). */
async function openOffline(page: Page, route: string): Promise<void> {
  const response = await page.goto(route);
  expect(response?.fromServiceWorker(), `${route} is answered by the service worker`).toBe(true);
}

/**
 * Rates the cards of the running study session, one rating per card, starting
 * at card `from` (1-based). Every card is turned over first, as a student does.
 */
async function rateCards(page: Page, qualities: Array<0 | 1 | 3 | 5>, from = 1): Promise<string[]> {
  const studied: string[] = [];
  for (const [offset, quality] of qualities.entries()) {
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', String(from + offset));
    const card = page.getByTestId('study-card');
    await expect(card).toHaveAttribute('data-side', 'front');
    studied.push((await card.getAttribute('data-card-id')) ?? '');
    await page.getByTestId('study-flip').click();
    await expect(card).toHaveAttribute('data-side', 'back');
    await expect(page.getByTestId('study-answer')).toBeVisible();
    await page.getByTestId(`study-rate-${quality}`).click();
  }
  return studied;
}

/** Answers the question on screen with option `option` and moves on (or finishes on the last one). */
async function answerQuestion(page: Page, option: number): Promise<void> {
  const choice = page.getByTestId('quiz-option').nth(option);
  await choice.click();
  await expect(choice).toHaveAttribute('data-state', 'selected');
  await page.getByTestId('quiz-submit').click();
  await expect(choice).toHaveAttribute('data-state', /^(correct|incorrect)$/);
  const next = page.getByTestId('quiz-next');
  const finish = page.getByTestId('quiz-finish');
  await expect(next.or(finish)).toBeVisible();
  if (await finish.isVisible()) await finish.click();
  else await next.click();
}

async function takeQuiz(page: Page, options: number[]): Promise<void> {
  for (const [index, option] of options.entries()) {
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', String(index));
    await answerQuestion(page, option);
  }
}

async function createDeckInApp(page: Page, name: string, cards: Array<{ question: string; answer: string }>): Promise<void> {
  await page.getByTestId('deck-create').click();
  await page.getByTestId('create-manual').click();
  await expect(page.getByTestId('deck-create-page')).toBeVisible();
  await page.getByTestId('deck-name-input').fill(name);
  for (const [index, card] of cards.entries()) {
    if ((await page.getByTestId('create-row').count()) <= index) await page.getByTestId('create-add-card').click();
    const row = page.getByTestId('create-row').nth(index);
    await row.getByTestId('card-question-input').fill(card.question);
    await row.getByTestId('card-answer-input').fill(card.answer);
  }
  await page.getByTestId('create-deck-save').click();
  await expect(page).toHaveURL(/\/flashcards$/);
  await expect(page.getByTestId('deck-card').filter({ hasText: name })).toBeVisible();
}

async function createQuizInApp(page: Page, title: string, question: { text: string; options: string[]; correct: number }): Promise<void> {
  await page.getByTestId('quiz-create-open').click();
  await page.getByTestId('quiz-create-manual').click();
  await expect(page.getByTestId('quiz-create-page')).toBeVisible();
  await page.getByTestId('quiz-title-input').fill(title);
  const row = page.getByTestId('edit-row').first();
  await row.getByTestId('question-text-input').fill(question.text);
  for (const [index, option] of question.options.entries()) {
    if ((await row.getByTestId('option-row').count()) <= index) await row.getByTestId('option-add').click();
    await row.getByTestId('option-row').nth(index).getByTestId('option-input').fill(option);
  }
  await row.getByTestId('option-row').nth(question.correct).getByTestId('option-correct').check();
  await page.getByTestId('create-quiz-save').click();
  await expect(page).toHaveURL(/\/quizzes$/);
  await expect(page.getByTestId('quiz-card').filter({ hasText: title })).toBeVisible();
}

interface LocalEntity {
  key: string;
  local: { deleted: boolean; data: Record<string, unknown> } | null;
}

interface OutboxRow {
  seq: number;
  acked?: boolean;
  op: { opId: string; kind: string; id?: string; entity?: string };
}

/** Changes this device has made and the server has not confirmed, oldest first. */
async function unsentOps(page: Page): Promise<OutboxRow['op'][]> {
  const outbox = (await readLocalStore<OutboxRow>(page, 'outbox')) ?? [];
  return outbox
    .filter((entry) => entry.acked !== true)
    .sort((a, b) => a.seq - b.seq)
    .map((entry) => entry.op);
}

/**
 * What the student sees on this device is exactly what the server holds:
 * every live deck, card and quiz, field by field, and nothing else.
 */
async function expectServerEqualsDevice(page: Page, client: ApiClient): Promise<void> {
  await expect
    .poll(
      async () => {
        const stored = (await readLocalStore<LocalEntity>(page, 'entities')) ?? [];
        const device = new Map(stored.filter((record) => record.local && !record.local.deleted).map((record) => [record.key, record.local!.data]));
        const { changes } = await client.pull();
        const server = new Map(changes.filter((change) => !change.deleted).map((change) => [`${change.entity}:${change.id}`, change.data]));
        const different: string[] = [];
        for (const key of new Set([...device.keys(), ...server.keys()])) {
          const here = device.get(key);
          const there = server.get(key);
          if (!here) different.push(`${key} is on the server but not on the device`);
          else if (!there) different.push(`${key} is on the device but not on the server`);
          else {
            for (const field of new Set([...Object.keys(here), ...Object.keys(there)])) {
              if (JSON.stringify(here[field] ?? null) !== JSON.stringify(there[field] ?? null)) {
                different.push(`${key}.${field}: device ${JSON.stringify(here[field])}, server ${JSON.stringify(there[field])}`);
              }
            }
          }
        }
        return different;
      },
      { message: 'The device and the server hold the same decks, cards and quizzes', timeout: 20_000 },
    )
    .toEqual([]);
}

interface StudyRecords {
  reviews: Array<{ card_id: string; quality: number }>;
  flashcardSessions: Array<{ content_id: string; questions_answered: number; correct_answers: number; completion: string | null }>;
  quizAttempts: Array<{ id: string; quiz_id: string; score: number; total_questions: number }>;
  quizSessions: number;
  xp: Array<{ source_type: string; source_id: string; amount: number }>;
}

/** Everything the server recorded about this student's studying. */
async function studyRecords(db: Db, user: TestUser): Promise<StudyRecords> {
  const [reviews, flashcardSessions, quizAttempts, quizSessions, xp] = await Promise.all([
    db.query<{ card_id: string; quality: number }>('SELECT card_id, quality FROM flashcard_review_log WHERE user_id = $1::uuid ORDER BY reviewed_at', [user.id]),
    db.query<{ content_id: string; questions_answered: number; correct_answers: number; completion: string | null }>(
      `SELECT content_id, questions_answered, correct_answers, metadata->>'completionId' AS completion
         FROM user_study_sessions WHERE user_id = $1::uuid AND session_type = 'flashcard' ORDER BY created_at`,
      [user.id],
    ),
    db.query<{ id: string; quiz_id: string; score: number; total_questions: number }>(
      'SELECT id, quiz_id, score::int AS score, total_questions FROM quiz_attempts WHERE user_id = $1::uuid ORDER BY completed_at',
      [user.id],
    ),
    db.query<{ count: string }>(`SELECT count(*) FROM user_study_sessions WHERE user_id = $1::uuid AND session_type = 'quiz'`, [user.id]),
    db.query<{ source_type: string; source_id: string; amount: number }>(
      `SELECT source_type, source_id, amount FROM xp_transactions
        WHERE user_id = $1::uuid AND source_type IN ('flashcard', 'quiz', 'perfect_quiz') ORDER BY created_at`,
      [user.id],
    ),
  ]);
  return { reviews, flashcardSessions, quizAttempts, quizSessions: Number(quizSessions[0]?.count ?? 0), xp };
}

interface CardRow {
  id: string;
  next_due: Date | null;
  last_reviewed: Date | null;
  ease_factor: number;
  interval: number;
  repetitions: number;
}

async function cardRows(db: Db, deckId: string): Promise<CardRow[]> {
  return db.query<CardRow>('SELECT id, next_due, last_reviewed, ease_factor, "interval", repetitions FROM flashcards WHERE deck_id = $1::uuid ORDER BY id', [deckId]);
}

/** Uploads one small text file straight to the server, as another device would have. */
async function seedFile(stack: StackInfo, user: TestUser, name: string, text: string): Promise<string> {
  const form = new FormData();
  form.append('files', new Blob([text], { type: 'text/plain' }), name);
  const response = await fetch(`${stack.apiBase}/files/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.token}`, Origin: stack.webUrl, 'X-Forwarded-For': user.clientAddress },
    body: form,
  });
  const body = (await response.json()) as { files?: Array<{ id: string }> };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.files![0].id;
}

// ───────────────────────────── flashcards ─────────────────────────────

test.describe('studying with no connection', () => {
  test('flashcards: a deck is studied start to finish offline, and reviews, the session and XP reach the server by themselves', async ({ page, context, user, api, db, signInAs }) => {
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Offline anatomy',
      cards: [
        { question: 'Largest organ of the body?', answer: 'The skin' },
        { question: 'How many chambers has the heart?', answer: 'Four' },
        { question: 'Where is the femur?', answer: 'In the thigh' },
      ],
    });
    const toasts = await recordToasts(context);

    await signInAs(page, user, { route: '/flashcards' });
    await expect(deckCard(page, deck.id)).toBeVisible();
    await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveAttribute('data-due', '3');
    await waitForServiceWorker(page);
    const before = await cardRows(db, deck.id);

    // ── no connection at all: the page itself comes from the service worker ──
    await goOffline(context);
    await reloadOffline(page);
    await expect(deckCard(page, deck.id)).toBeVisible();

    await deckCard(page, deck.id).getByTestId('card-start').click();
    await expect(page.getByTestId('study-session')).toBeVisible();
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-total', '3');
    await expect(page.getByTestId('study-question')).toHaveText('Largest organ of the body?');

    // Good, easy, again.
    const studied = await rateCards(page, [3, 5, 0]);
    expect(studied).toEqual(deck.cardIds);

    await expect(page.getByTestId('study-complete')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Study session complete!' })).toBeVisible();
    await expect(page.getByTestId('study-result-reviewed')).toHaveText('3');
    await expect(page.getByTestId('study-result-easy')).toHaveText('1');
    await expect(page.getByTestId('study-result-good')).toHaveText('1');
    await expect(page.getByTestId('study-result-practice')).toHaveText('1');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    await expect(page.getByTestId('save-status')).toContainText('Saved on this device');

    // Nothing has left the device, and nothing is lost: three reviews and the session wait to be sent.
    expect((await unsentOps(page)).map((op) => op.kind)).toEqual(['review', 'review', 'review', 'flashcard_session']);
    expect(await studyRecords(db, user)).toMatchObject({ reviews: [], flashcardSessions: [], xp: [] });

    // Back in the list the deck has nothing due any more — also after another offline reload.
    await page.getByTestId('study-back').click();
    await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveAttribute('data-due', '0');
    await reloadOffline(page);
    await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveAttribute('data-due', '0');

    // ── the connection returns; the student touches nothing ──
    await goOnline(context);
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');
    await expect(page.getByTestId('save-status')).toContainText('All changes saved');

    const records = await studyRecords(db, user);
    expect(records.reviews.map((review) => review.quality)).toEqual([3, 5, 0]);
    expect(records.reviews.map((review) => review.card_id)).toEqual(deck.cardIds);
    expect(records.flashcardSessions).toHaveLength(1);
    expect(records.flashcardSessions[0]).toMatchObject({ content_id: deck.id, questions_answered: 3, correct_answers: 2 });
    expect(records.flashcardSessions[0].completion).toBeTruthy();
    // XP for the session: once.
    expect(records.xp.filter((entry) => entry.source_type === 'flashcard')).toHaveLength(1);
    expect(records.xp[0].amount).toBeGreaterThan(0);

    // Every card has a new schedule on the server: reviewed now, due later.
    const after = await cardRows(db, deck.id);
    const now = Date.now();
    for (const [index, row] of after.entries()) {
      expect(before[index].last_reviewed, 'the card had never been reviewed').toBeNull();
      expect(row.last_reviewed, 'the review reached the server').not.toBeNull();
      expect(row.next_due!.getTime(), 'the card is scheduled in the future').toBeGreaterThan(now);
      expect(row.next_due!.getTime()).not.toBe(before[index].next_due!.getTime());
    }
    const repetitions = new Map(after.map((row) => [row.id, row.repetitions]));
    expect(deck.cardIds.map((id) => repetitions.get(id))).toEqual([1, 1, 0]);

    await expectServerEqualsDevice(page, client);
    expect(toasts, 'no toast of any kind — in particular no error').toEqual([]);
  });

  for (const mode of ['hang', 'fail'] as const) {
    test(`dead Wi-Fi (${mode === 'hang' ? 'requests never answer' : 'requests fail'}): flashcards and a quiz work from the device, then everything syncs by itself`, async ({ page, context, user, api, db, signInAs }) => {
      // A dead connection is only noticed when requests fail; getting back to "saved" waits for the app's own retry.
      test.setTimeout(180_000);
      const client = api(user);
      const deck = await client.seedDeck({
        name: 'Captive portal deck',
        cards: [
          { question: 'Capital of Japan?', answer: 'Tokyo' },
          { question: 'Capital of Peru?', answer: 'Lima' },
        ],
      });
      const quiz = await client.seedQuiz({ title: 'Captive portal quiz', questions: THREE_QUESTIONS });
      const toasts = await recordToasts(context);

      await signInAs(page, user, { route: '/flashcards' });
      await expect(deckCard(page, deck.id)).toBeVisible();
      await waitForServiceWorker(page);

      // The browser still says "online"; the API is unreachable.
      const dead = await deadNetwork(context, { mode });
      await page.reload();
      expect(await page.evaluate(() => navigator.onLine)).toBe(true);

      // The list is there from the device's own copy — no spinner waiting for the network.
      await expect(deckCard(page, deck.id)).toBeVisible();
      await expect(page.getByTestId('decks-loading')).toHaveCount(0);

      await deckCard(page, deck.id).getByTestId('card-start').click();
      await expect(page.getByTestId('study-session')).toBeVisible();
      await expect(page.getByTestId('study-loading')).toHaveCount(0);
      await rateCards(page, [5, 3]);
      await expect(page.getByTestId('study-complete')).toBeVisible();
      await expect(page.getByTestId('study-result-reviewed')).toHaveText('2');

      // A full page load of the quiz list, still with a dead network.
      await page.goto('/quizzes');
      await expect(quizCard(page, quiz.id)).toBeVisible();
      await expect(page.getByTestId('quizzes-loading')).toHaveCount(0);
      await quizCard(page, quiz.id).getByTestId('card-start').click();
      await expect(page.getByTestId('quiz-take-page')).toBeVisible();
      await expect(page.getByTestId('quiz-take-loading')).toHaveCount(0);
      // Right, wrong, right.
      await takeQuiz(page, [1, 3, 2]);
      await expect(page.getByTestId('quiz-results')).toBeVisible();
      await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '67');
      await expect(page.getByTestId('quiz-results-correct')).toHaveText('2/3');
      await expect(page.getByTestId('quiz-finishing')).toHaveCount(0);

      // The app has worked out that it cannot reach the server and says so quietly.
      await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline', { timeout: 30_000 });
      expect(dead.blocked).toBeGreaterThan(0);
      expect(await studyRecords(db, user)).toMatchObject({ reviews: [], flashcardSessions: [], quizAttempts: [], xp: [] });
      expect((await unsentOps(page)).map((op) => op.kind)).toEqual(['review', 'review', 'flashcard_session', 'quiz_attempt']);

      // ── the Wi-Fi works again. No browser event announces that; the app's own retry finds out. ──
      await dead.restore();
      await waitForSynced(page, { timeout: 120_000 });
      await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');
      await expect(page.getByTestId('save-status')).toContainText('All changes saved');

      const records = await studyRecords(db, user);
      expect(records.reviews.map((review) => review.quality)).toEqual([5, 3]);
      expect(records.flashcardSessions).toHaveLength(1);
      expect(records.flashcardSessions[0]).toMatchObject({ content_id: deck.id, questions_answered: 2, correct_answers: 2 });
      expect(records.quizAttempts).toHaveLength(1);
      expect(records.quizAttempts[0]).toMatchObject({ quiz_id: quiz.id, score: 67, total_questions: 3 });
      expect(records.quizSessions).toBe(1);
      expect(records.xp.map((entry) => entry.source_type).sort()).toEqual(['flashcard', 'quiz']);

      await expectServerEqualsDevice(page, client);
      expect(toasts, 'no error toast while the network was dead').toEqual([]);
    });
  }

  // ───────────────────────────── quizzes ─────────────────────────────

  test('quiz: taken from the first question to the results offline; exactly one attempt with the right score arrives, and XP once', async ({ page, context, user, api, db, signInAs }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Offline general knowledge', questions: THREE_QUESTIONS });
    const toasts = await recordToasts(context);

    await signInAs(page, user, { route: '/quizzes' });
    await expect(quizCard(page, quiz.id)).toBeVisible();
    await waitForServiceWorker(page);

    await goOffline(context);
    await reloadOffline(page);
    await expect(quizCard(page, quiz.id)).toBeVisible();

    await quizCard(page, quiz.id).getByTestId('card-start').click();
    await expect(page.getByTestId('quiz-take-page')).toBeVisible();
    await expect(page.getByTestId('quiz-progress')).toHaveText('Question 1 of 3');

    // Right, right, wrong — with an offline reload in the middle.
    await answerQuestion(page, 1);
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', '1');
    await reloadOffline(page);
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', '1');
    await answerQuestion(page, 0);
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', '2');
    await answerQuestion(page, 0);

    const results = page.getByTestId('quiz-results');
    await expect(results).toBeVisible();
    await expect(results).toHaveAttribute('data-score', '67');
    await expect(page.getByTestId('quiz-results-correct')).toHaveText('2/3');
    await expect(page.getByTestId('quiz-results-score')).toHaveText('67%');
    await expect(page.getByTestId('quiz-result-row')).toHaveCount(3);
    await expect(page.locator('[data-testid="quiz-result-row"][data-correct="true"]')).toHaveCount(2);
    await expect(page.getByTestId('quiz-results-unsaved')).toHaveCount(0);

    // Reloading the results offline shows them again and does not record a second attempt.
    await reloadOffline(page);
    await expect(results).toHaveAttribute('data-score', '67');
    expect((await unsentOps(page)).map((op) => op.kind)).toEqual(['quiz_attempt']);
    expect((await studyRecords(db, user)).quizAttempts).toEqual([]);

    // The list shows the attempt straight away, from the device.
    await page.getByTestId('quiz-results-back').click();
    await expect(quizCard(page, quiz.id).getByTestId('card-best-score')).toContainText('67');

    await goOnline(context);
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toContainText('All changes saved');

    const records = await studyRecords(db, user);
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ quiz_id: quiz.id, score: 67, total_questions: 3 });
    expect(records.quizSessions).toBe(1);
    expect(records.xp).toHaveLength(1);
    expect(records.xp[0]).toMatchObject({ source_type: 'quiz', source_id: records.quizAttempts[0].id });
    expect(records.xp[0].amount).toBeGreaterThan(0);

    const [stored] = await client.quizzes();
    expect(stored.data.stats).toMatchObject({ attempts: 1, bestScore: 67 });
    await expect(quizCard(page, quiz.id).getByTestId('card-best-score')).toContainText('67');
    await expectServerEqualsDevice(page, client);
    expect(toasts).toEqual([]);
  });

  // ───────────────────────────── creating and editing ─────────────────────────────

  test('a deck and a quiz made offline, a card edited and another deleted, arrive on the server exactly as left', async ({ page, context, user, api, db, signInAs }) => {
    const client = api(user);
    const toasts = await recordToasts(context);
    const cards = [
      { question: 'First law of motion?', answer: 'Inertia' },
      { question: 'Second law of motion?', answer: 'F = ma' },
      { question: 'Third law of motion?', answer: 'Action and reaction' },
    ];

    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.getByTestId('decks-empty')).toBeVisible();
    await waitForServiceWorker(page);
    await goOffline(context);
    await reloadOffline(page);

    await createDeckInApp(page, 'Newton offline', cards);
    const created = page.getByTestId('deck-card').filter({ hasText: 'Newton offline' });
    await expect(created.getByTestId('deck-card-count')).toHaveText('3 cards');
    await expect(created.getByTestId('deck-pending')).toBeVisible();

    // Edit the first card's answer and delete the second card.
    await created.getByTestId('card-edit').click();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await expect(page.getByTestId('edit-row')).toHaveCount(3);
    const first = page.getByTestId('edit-row').nth(0);
    await first.getByTestId('card-answer-input').fill('An object keeps its state of motion');
    await first.getByTestId('card-answer-input').blur();
    await page.getByTestId('edit-row').nth(1).getByTestId('row-remove').click();
    await expect(page.getByTestId('edit-row')).toHaveCount(2);
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await page.getByTestId('edit-done').click();
    await expect(page).toHaveURL(/\/flashcards$/);
    await expect(created.getByTestId('deck-card-count')).toHaveText('2 cards');

    // A quiz, typed in.
    await openOffline(page, '/quizzes');
    await createQuizInApp(page, 'Newton quiz offline', { text: 'Unit of force?', options: ['Newton', 'Joule', 'Watt', 'Pascal'], correct: 0 });

    // Still there after loading the pages again with no connection.
    await reloadOffline(page);
    await expect(page.getByTestId('quiz-card').filter({ hasText: 'Newton quiz offline' })).toBeVisible();
    await openOffline(page, '/flashcards');
    await expect(created.getByTestId('deck-card-count')).toHaveText('2 cards');
    await created.getByTestId('card-edit').click();
    await expect(page.getByTestId('edit-row')).toHaveCount(2);
    await expect(page.getByTestId('edit-row').nth(0).getByTestId('card-answer-input')).toHaveValue('An object keeps its state of motion');
    await expect(page.getByTestId('edit-row').nth(1).getByTestId('card-question-input')).toHaveValue('Third law of motion?');

    // The server knows nothing yet.
    expect(await client.decks()).toEqual([]);
    expect(await client.quizzes()).toEqual([]);

    await goOnline(context);
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toContainText('All changes saved');

    const decks = await client.decks();
    expect(decks).toHaveLength(1);
    expect(decks[0].name).toBe('Newton offline');
    expect(decks[0].cards.map(({ question, answer }) => ({ question, answer }))).toEqual([
      { question: 'First law of motion?', answer: 'An object keeps its state of motion' },
      { question: 'Third law of motion?', answer: 'Action and reaction' },
    ]);
    const quizzes = await client.quizzes();
    expect(quizzes).toHaveLength(1);
    expect(quizzes[0].title).toBe('Newton quiz offline');
    expect(quizzes[0].questions).toHaveLength(1);
    expect(quizzes[0].questions[0]).toMatchObject({ question: 'Unit of force?', options: ['Newton', 'Joule', 'Watt', 'Pascal'], correctAnswer: 0 });

    // No duplicates in the tables, and the deleted card is not a live row.
    const counts = await db.one<{ decks: string; cards: string; quizzes: string }>(
      `SELECT (SELECT count(*) FROM flashcard_decks WHERE user_id = $1::uuid) AS decks,
              (SELECT count(*) FROM flashcards f JOIN flashcard_decks d ON d.id = f.deck_id WHERE d.user_id = $1::uuid) AS cards,
              (SELECT count(*) FROM quizzes WHERE user_id = $1::uuid) AS quizzes`,
      [user.id],
    );
    expect(counts).toEqual({ decks: '1', cards: '2', quizzes: '1' });
    const everyCard = (await client.pull()).changes.filter((change) => change.entity === 'card');
    expect(everyCard.filter((card) => !card.deleted)).toHaveLength(2);
    expect(everyCard.filter((card) => card.data.question === 'Second law of motion?' && !card.deleted)).toEqual([]);

    await expectServerEqualsDevice(page, client);
    expect(toasts).toEqual(['Flashcard deck created!', 'Quiz saved']);
  });

  // ───────────────────────────── schedules ─────────────────────────────

  test('saved review schedules are respected: Start studies only what is due; practice leaves schedules alone', async ({ page, user, api, db, signInAs }) => {
    const client = api(user);
    const mixed = await seedScheduledDeck(client, 'Mixed schedule', [
      { question: 'Due: overdue by two days', answer: 'a1', dueInDays: -2 },
      { question: 'Later: in three days', answer: 'a2', dueInDays: 3 },
      { question: 'Due: never reviewed', answer: 'a3', dueInDays: null },
      { question: 'Later: in ten days', answer: 'a4', dueInDays: 10 },
    ]);
    const done = await seedScheduledDeck(client, 'Nothing due', [
      { question: 'Scheduled one', answer: 'b1', dueInDays: 2 },
      { question: 'Scheduled two', answer: 'b2', dueInDays: 5 },
      { question: 'Scheduled three', answer: 'b3', dueInDays: 9 },
    ]);
    const doneBefore = await cardRows(db, done.id);
    const mixedBefore = new Map((await cardRows(db, mixed.id)).map((row) => [row.id, row]));

    await signInAs(page, user, { route: '/flashcards' });
    await expect(deckCard(page, mixed.id).getByTestId('deck-card-count')).toHaveText('4 cards');
    await expect(deckCard(page, mixed.id).getByTestId('deck-due')).toHaveText('2 due');
    await expect(deckCard(page, done.id).getByTestId('deck-due')).toHaveText('All caught up');

    // ── Start: the two due cards, never-reviewed first, and not the scheduled ones ──
    await deckCard(page, mixed.id).getByTestId('card-start').click();
    await expect(page.getByTestId('study-session')).toBeVisible();
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-total', '2');
    const studied = await rateCards(page, [3, 3]);
    expect(studied).toEqual([mixed.cardIds[2], mixed.cardIds[0]]);
    await expect(page.getByTestId('study-complete')).toBeVisible();
    await expect(page.getByTestId('study-result-reviewed')).toHaveText('2');
    await waitForSynced(page);

    const mixedAfter = new Map((await cardRows(db, mixed.id)).map((row) => [row.id, row]));
    for (const id of [mixed.cardIds[1], mixed.cardIds[3]]) {
      expect(mixedAfter.get(id), 'a card that was not due keeps its schedule').toEqual(mixedBefore.get(id));
    }
    for (const id of [mixed.cardIds[0], mixed.cardIds[2]]) {
      expect(mixedAfter.get(id)!.next_due!.getTime(), 'a studied card is scheduled again').toBeGreaterThan(Date.now());
      expect(mixedAfter.get(id)!.last_reviewed).not.toEqual(mixedBefore.get(id)!.last_reviewed);
    }
    expect((await studyRecords(db, user)).reviews.map((review) => review.card_id)).toEqual([mixed.cardIds[2], mixed.cardIds[0]]);

    // Starting the same deck again: nothing is due now.
    await page.getByTestId('study-back').click();
    await expect(deckCard(page, mixed.id).getByTestId('deck-due')).toHaveText('All caught up');

    // ── a deck with nothing due: caught up, with practice on offer ──
    await deckCard(page, done.id).getByTestId('card-start').click();
    await expect(page.getByTestId('study-caught-up')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'All caught up' })).toBeVisible();
    await expect(page.getByTestId('study-next-due')).toContainText('The next card is due');
    await expect(page.getByTestId('study-session')).toHaveCount(0);

    await page.getByTestId('practice-anyway').click();
    await expect(page.getByTestId('study-session')).toBeVisible();
    await expect(page.getByTestId('study-practice-note')).toBeVisible();
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-total', '3');
    await rateCards(page, [0, 5, 3]);
    await expect(page.getByTestId('study-complete')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Practice complete!' })).toBeVisible();
    await expect(page.getByTestId('study-complete')).toContainText('Practice does not change when cards are due');
    await waitForSynced(page);

    // Practice changed no schedule and logged no review, on the server …
    expect(await cardRows(db, done.id)).toEqual(doneBefore);
    const reviews = (await studyRecords(db, user)).reviews;
    expect(reviews.filter((review) => done.cardIds.includes(review.card_id))).toEqual([]);
    expect(reviews).toHaveLength(2);
    // … and on this device: the deck is still caught up.
    await page.getByTestId('study-back').click();
    await expect(deckCard(page, done.id).getByTestId('deck-due')).toHaveText('All caught up');
    await deckCard(page, done.id).getByTestId('card-start').click();
    await expect(page.getByTestId('study-caught-up')).toBeVisible();
    await expectServerEqualsDevice(page, client);
  });

  // ───────────────────────────── what needs a connection ─────────────────────────────

  test('offline, AI generation, the Tutor and deleting files are switched off with an explanation, never an error', async ({ page, context, user, api, db, signInAs, stack }) => {
    const client = api(user);
    await client.seedDeck({ name: 'Any deck' });
    await client.seedQuiz({ title: 'Any quiz' });
    const fileId = await seedFile(stack, user, 'lecture-notes.txt', 'Mitochondria are the powerhouse of the cell.');
    const toasts = await recordToasts(context);
    // Nothing below may reach the generation or delete endpoints.
    const forbidden: string[] = [];
    const watch = (request: Request) => {
      const url = request.url();
      if (!url.startsWith(stack.apiUrl) || request.method() === 'GET' || request.method() === 'OPTIONS') return;
      if (/\/(generate|chat|files)\b/.test(url)) forbidden.push(`${request.method()} ${url}`);
    };
    context.on('request', watch);

    await signInAs(page, user, { route: '/flashcards' });
    await waitForServiceWorker(page);

    // ── Flashcards: the generation dialog, opened while online, switches itself off when the connection goes ──
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-from-topic').click();
    const flashcardDialog = page.getByTestId('generate-dialog');
    await expect(flashcardDialog).toBeVisible();
    await expect(flashcardDialog.getByTestId('generate-submit')).toBeEnabled();
    await expect(flashcardDialog.getByTestId('offline-notice')).toHaveCount(0);
    await flashcardDialog.getByTestId('generate-topic').fill('Cell biology');

    await goOffline(context);
    await expect(flashcardDialog.getByTestId('offline-notice')).toContainText('Generating flashcards needs a connection');
    await expect(flashcardDialog.getByTestId('generate-submit')).toBeDisabled();
    // What was typed is not thrown away, and pressing Enter in the form sends nothing.
    await flashcardDialog.getByTestId('generate-topic').press('Enter');
    await expect(flashcardDialog.getByTestId('generate-topic')).toHaveValue('Cell biology');
    await expect(flashcardDialog.getByTestId('generate-error')).toHaveCount(0);
    for (const generateMode of ['files', 'notes'] as const) {
      await flashcardDialog.getByTestId(`generate-mode-${generateMode}`).click();
      await expect(flashcardDialog.getByTestId('offline-notice')).toBeVisible();
      await expect(flashcardDialog.getByTestId('generate-submit')).toBeDisabled();
    }

    // Opened offline: the AI choices cannot be picked; writing a deck by hand still can.
    await reloadOffline(page);
    await page.getByTestId('deck-create').click();
    const createOptions = page.getByTestId('create-options');
    await expect(createOptions.getByTestId('offline-notice')).toContainText('needs a connection');
    await expect(createOptions.getByTestId('create-from-files')).toBeDisabled();
    await expect(createOptions.getByTestId('create-from-topic')).toBeDisabled();
    await expect(createOptions.getByTestId('create-import')).toBeDisabled();
    await expect(createOptions.getByTestId('create-manual')).toBeEnabled();

    // ── Quizzes ──
    await openOffline(page, '/quizzes');
    await page.getByTestId('quiz-create-open').click();
    const quizOptions = page.getByTestId('quiz-create-options');
    await expect(quizOptions.getByTestId('offline-notice')).toContainText('Generating or importing a quiz needs a connection');
    for (const key of ['files', 'topic', 'notes', 'import']) await expect(quizOptions.getByTestId(`quiz-create-${key}`)).toBeDisabled();
    await expect(quizOptions.getByTestId('quiz-create-manual')).toBeEnabled();

    // The generation dialog opened with a connection that then drops.
    await goOnline(context);
    await waitForSynced(page);
    await quizOptions.getByTestId('quiz-create-notes').click();
    const quizDialog = page.getByTestId('quiz-generate-modal');
    await expect(quizDialog).toBeVisible();
    await expect(quizDialog.getByTestId('generate-submit')).toBeEnabled();
    await quizDialog.getByTestId('generate-notes-input').fill('Osmosis is the movement of water across a membrane.');
    await goOffline(context);
    await expect(quizDialog.getByTestId('offline-notice')).toContainText('Generating a quiz needs a connection');
    await expect(quizDialog.getByTestId('generate-submit')).toBeDisabled();
    await expect(quizDialog.getByTestId('generate-notes-input')).toHaveValue('Osmosis is the movement of water across a membrane.');
    await expect(quizDialog.getByTestId('generate-error')).toHaveCount(0);
    for (const generateMode of ['topic', 'files'] as const) {
      await quizDialog.getByTestId(`generate-mode-${generateMode}`).click();
      await expect(quizDialog.getByTestId('generate-submit')).toBeDisabled();
      await expect(quizDialog.getByTestId('offline-notice')).toBeVisible();
    }

    // ── Tutor ──
    await openOffline(page, '/chat');
    const composer = page.getByTestId('tutor-composer');
    await expect(composer.getByTestId('offline-notice')).toContainText('The Tutor needs a connection');
    await expect(composer.getByTestId('tutor-input')).toBeDisabled();
    await expect(composer.getByTestId('tutor-send')).toBeDisabled();
    await expect(page.getByTestId('tutor-messages-error')).toHaveCount(0);

    // ── Files: deleting ──
    await goOnline(context);
    await page.goto('/files');
    const file = page.locator(`[data-testid="file-item"][data-file-id="${fileId}"]`);
    await expect(file).toBeVisible();
    await waitForSynced(page);
    await goOffline(context);
    await expect(page.getByTestId('files-offline-note')).toContainText('Connect to the internet to delete files.');
    await file.getByTestId('file-menu-button').click();
    await expect(page.getByTestId('file-delete')).toBeDisabled();
    await expect(page.getByTestId('file-delete-disabled-reason')).toHaveText('Connect to the internet to delete files.');
    // A click that gets through anyway does nothing.
    await page.getByTestId('file-delete').click({ force: true });
    await expect(file).toBeVisible();

    await goOnline(context);
    await waitForSynced(page);
    context.off('request', watch);

    // Nothing was generated, sent or deleted, and nothing was reported as an error.
    expect(forbidden).toEqual([]);
    expect(await db.query('SELECT id FROM files WHERE user_id = $1::uuid', [user.id])).toHaveLength(1);
    expect(await client.decks()).toHaveLength(1);
    expect(await client.quizzes()).toHaveLength(1);
    expect(toasts).toEqual([]);
  });

  // ───────────────────────────── a long time offline ─────────────────────────────

  test('a long offline session with many reloads loses nothing, and one sync delivers all of it', async ({ page, context, user, api, db, signInAs, stack }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Long haul deck',
      cards: [
        { question: 'Card one?', answer: 'One' },
        { question: 'Card two?', answer: 'Two' },
        { question: 'Card three?', answer: 'Three' },
      ],
    });
    const quiz = await client.seedQuiz({ title: 'Long haul quiz', questions: THREE_QUESTIONS });

    await signInAs(page, user, { route: '/flashcards' });
    await expect(deckCard(page, deck.id)).toBeVisible();
    await waitForServiceWorker(page);
    await goOffline(context);
    await reloadOffline(page); // 1

    // Study two of three cards, reload in the middle of the session, finish it.
    await deckCard(page, deck.id).getByTestId('card-start').click();
    await rateCards(page, [3, 1]);
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '3');
    await reloadOffline(page); // 2
    await expect(page.getByTestId('study-progress')).toHaveAttribute('data-current', '3');
    await rateCards(page, [5], 3);
    await expect(page.getByTestId('study-complete')).toBeVisible();

    // A new deck.
    await openOffline(page, '/flashcards'); // 3
    await createDeckInApp(page, 'Made on the train', [
      { question: 'Tunnel?', answer: 'No signal' },
      { question: 'Bridge?', answer: 'Still no signal' },
    ]);

    // Rename the first deck.
    await deckCard(page, deck.id).getByTestId('card-edit').click();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await page.getByTestId('deck-name-input').fill('Long haul deck (renamed)');
    await page.getByTestId('deck-name-input').blur();
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await reloadOffline(page); // 4
    await expect(page.getByTestId('deck-name-input')).toHaveValue('Long haul deck (renamed)');

    // A whole quiz, with a reload after the first answer.
    await openOffline(page, '/quizzes'); // 5
    await quizCard(page, quiz.id).getByTestId('card-start').click();
    await answerQuestion(page, 1);
    await reloadOffline(page); // 6
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', '1');
    await answerQuestion(page, 0);
    await answerQuestion(page, 2);
    await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '100');
    await page.getByTestId('quiz-results-back').click();

    // A new quiz.
    await createQuizInApp(page, 'Made on the train too', { text: 'Offline?', options: ['Yes', 'No'], correct: 0 });
    await reloadOffline(page); // 7

    // Everything is on screen after the last reload …
    await expect(page.getByTestId('quiz-card')).toHaveCount(2);
    await expect(quizCard(page, quiz.id).getByTestId('card-best-score')).toContainText('100');
    await openOffline(page, '/flashcards'); // 8
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await expect(deckCard(page, deck.id).getByTestId('deck-name')).toHaveText('Long haul deck (renamed)');
    await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveText('All caught up');
    await expect(page.getByTestId('deck-card').filter({ hasText: 'Made on the train' }).getByTestId('deck-card-count')).toHaveText('2 cards');

    // … and every change is still queued, in the order it was made.
    const queued = await unsentOps(page);
    expect(queued.map((op) => op.kind)).toEqual(['review', 'review', 'review', 'flashcard_session', 'put', 'put', 'put', 'patch', 'quiz_attempt', 'put']);
    expect(await studyRecords(db, user)).toMatchObject({ reviews: [], flashcardSessions: [], quizAttempts: [], xp: [] });

    // ── back online: the first request to the server carries all of it ──
    const pushes: Array<{ ops: Array<{ opId: string }> }> = [];
    const onRequest = (request: Request) => {
      if (request.method() === 'POST' && request.url() === `${stack.apiBase}/sync/push`) pushes.push(request.postDataJSON() as { ops: Array<{ opId: string }> });
    };
    context.on('request', onRequest);
    await goOnline(context);
    await waitForSynced(page);
    context.off('request', onRequest);
    await expect(page.getByTestId('save-status')).toContainText('All changes saved');

    expect(pushes.length, 'one sync was enough').toBe(1);
    expect(pushes[0].ops.map((op) => op.opId)).toEqual(queued.map((op) => op.opId));

    const records = await studyRecords(db, user);
    expect(records.reviews.map((review) => review.quality)).toEqual([3, 1, 5]);
    expect(records.flashcardSessions).toHaveLength(1);
    expect(records.flashcardSessions[0]).toMatchObject({ content_id: deck.id, questions_answered: 3, correct_answers: 2 });
    expect(records.quizAttempts).toHaveLength(1);
    expect(records.quizAttempts[0]).toMatchObject({ quiz_id: quiz.id, score: 100, total_questions: 3 });
    expect(records.xp.map((entry) => entry.source_type).sort()).toEqual(['flashcard', 'perfect_quiz', 'quiz']);

    const decks = await client.decks();
    expect(decks.map((entry) => entry.name).sort()).toEqual(['Long haul deck (renamed)', 'Made on the train']);
    expect(decks.find((entry) => entry.name === 'Made on the train')!.cards.map((card) => card.question)).toEqual(['Tunnel?', 'Bridge?']);
    expect((await client.quizzes()).map((entry) => entry.title).sort()).toEqual(['Long haul quiz', 'Made on the train too']);
    await expectServerEqualsDevice(page, client);
  });
});
