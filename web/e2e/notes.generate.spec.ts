import type { Page, Request } from '@playwright/test';
import { test, expect, waitForSynced, type ApiClient, type Db, type StackInfo, type TestUser } from './support/fixtures';

// Uploads, three attempts per unanswered generation request and two browsers' worth of pages; the machine is shared with other suites.
test.describe.configure({ timeout: 180_000 });

const TOASTS = '#_rht_toaster [role="status"]';
/** What the server of this stack (no AI key) says, and what the dialogs show for it. */
const NO_AI_MESSAGE = 'AI features are not configured on this server.';

const NOTES = [
  'Photosynthesis is how plants turn light into chemical energy.',
  'It happens in the chloroplasts, which contain the green pigment chlorophyll.',
  'The light reactions split water and release oxygen; the Calvin cycle uses carbon dioxide to build glucose.',
  'Overall: 6 CO2 + 6 H2O + light -> C6H12O6 + 6 O2.',
].join('\n');

const GENERATED_CARDS = [
  { question: 'Where does photosynthesis happen?', answer: 'In the chloroplasts.' },
  { question: 'Which pigment makes chloroplasts green?', answer: 'Chlorophyll.' },
  { question: 'What do the light reactions release?', answer: 'Oxygen, from splitting water.' },
  { question: 'What does the Calvin cycle build?', answer: 'Glucose, from carbon dioxide.' },
  { question: 'What is the overall equation of photosynthesis?', answer: '6 CO2 + 6 H2O + light -> C6H12O6 + 6 O2' },
];

const GENERATED_QUIZ = {
  title: 'Photosynthesis check',
  description: 'Five questions on the light reactions and the Calvin cycle.',
  difficulty: 'medium',
  category: 'general',
  tags: [] as string[],
  questions: [
    { question: 'Where does photosynthesis take place?', options: ['Mitochondria', 'Chloroplasts', 'Nucleus', 'Ribosomes'], correctAnswer: 1, explanation: 'Chloroplasts hold the chlorophyll.' },
    { question: 'Which gas do the light reactions release?', options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Hydrogen'], correctAnswer: 0, explanation: 'Water is split and oxygen is released.' },
    { question: 'What does the Calvin cycle produce?', options: ['Water', 'Chlorophyll', 'Glucose', 'Light'], correctAnswer: 2, explanation: 'It fixes carbon dioxide into glucose.' },
    { question: 'Which pigment absorbs the light?', options: ['Keratin', 'Melanin', 'Haemoglobin', 'Chlorophyll'], correctAnswer: 3, explanation: 'Chlorophyll is the green pigment.' },
    { question: 'Which of these is a raw material of photosynthesis?', options: ['Glucose', 'Carbon dioxide', 'Oxygen', 'Starch'], correctAnswer: 1, explanation: 'CO2 and water go in.' },
  ],
};

interface ErrorBody {
  error?: { code?: string; message?: string };
}

interface Seen {
  body: Record<string, unknown>;
  status: number;
  answer: ErrorBody | null;
}

/** Records every request the page sends to a generation endpoint, with what came back. */
function watchGeneration(page: Page, url: string): Seen[] {
  const seen: Seen[] = [];
  page.on('response', async (response) => {
    const request: Request = response.request();
    if (request.url() !== url || request.method() !== 'POST') return;
    const answer = (await response.json().catch(() => null)) as ErrorBody | null;
    seen.push({ body: request.postDataJSON() as Record<string, unknown>, status: response.status(), answer });
  });
  return seen;
}

/** Asserts that the real server took the request as valid and stopped only because it has no AI. */
async function expectOnlyAiMissing(seen: Seen[], what: string): Promise<Record<string, unknown>> {
  // The web client asks up to three times when the answer is 503.
  await expect.poll(() => seen.length, { message: `${what}: requests answered` }).toBeGreaterThanOrEqual(1);
  for (const attempt of seen) {
    expect(attempt.status, `${what}: ${JSON.stringify(attempt.answer)}`).toBe(503);
    expect(attempt.answer?.error?.code, what).toBe('AI_NOT_CONFIGURED');
    expect(attempt.answer?.error?.message, what).toBe(NO_AI_MESSAGE);
  }
  return seen[0].body;
}

async function studyRows(db: Db, user: TestUser): Promise<{ decks: number; cards: number; quizzes: number }> {
  const decks = await db.query('SELECT 1 FROM flashcard_decks WHERE user_id = $1::uuid', [user.id]);
  const cards = await db.query('SELECT 1 FROM flashcards WHERE user_id = $1::uuid', [user.id]);
  const quizzes = await db.query('SELECT 1 FROM quizzes WHERE user_id = $1::uuid', [user.id]);
  return { decks: decks.length, cards: cards.length, quizzes: quizzes.length };
}

/**
 * Stands in for the AI behind POST /flashcards/generate: answers with a
 * realistic payload, after storing the deck through the server's own
 * deck-with-cards endpoint (the real route stores what the AI wrote before it
 * answers). Everything else — validation aside — is the real app and server.
 */
async function stubFlashcardGeneration(page: Page, stack: StackInfo, client: ApiClient, deckName: string): Promise<Array<Record<string, unknown>>> {
  const received: Array<Record<string, unknown>> = [];
  await page.route(`${stack.apiBase}/flashcards/generate`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    received.push(route.request().postDataJSON() as Record<string, unknown>);
    const saved = await client.post<{ deckId: string; deckName: string; cardCount: number }>('/flashcards/manual', {
      deckName,
      flashcards: GENERATED_CARDS.map((card) => ({ q: card.question, a: card.answer })),
    });
    if (saved.status !== 200) throw new Error(`Storing the generated deck failed: ${saved.status} ${JSON.stringify(saved.data)}`);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        deckId: saved.data.deckId,
        deckName: saved.data.deckName,
        cardCount: saved.data.cardCount,
        cards: GENERATED_CARDS.map((card, index) => ({ id: `generated-${index}`, question: card.question, answer: card.answer, citation: null })),
      }),
    });
  });
  return received;
}

/** Stands in for the AI behind POST /quiz/generate (which only generates: the app saves the quiz itself). */
async function stubQuizGeneration(page: Page, stack: StackInfo, title: string): Promise<Array<Record<string, unknown>>> {
  const received: Array<Record<string, unknown>> = [];
  await page.route(`${stack.apiBase}/quiz/generate`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    received.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...GENERATED_QUIZ, title }) });
  });
  return received;
}

/** Uploads a file through the Files page and waits until the server has dealt with it. */
async function uploadThroughFilesPage(page: Page, file: { name: string; mimeType: string; text: string }, expected: 'completed' | 'failed'): Promise<string> {
  await page.goto('/files');
  await expect(page.getByTestId('files-page')).toBeVisible();
  await page.getByTestId('files-upload-button').click();
  await expect(page.getByTestId('file-upload-modal')).toBeVisible();
  await page.getByTestId('file-upload-input').setInputFiles({ name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.text, 'utf8') });
  await expect(page.getByTestId('file-upload-selected')).toContainText(file.name);
  await page.getByTestId('file-upload-submit').click();
  await expect(page.getByTestId('file-upload-modal')).toHaveCount(0);

  const item = page.getByTestId('file-item').filter({ hasText: file.name });
  await expect(item).toHaveCount(1, { timeout: 30_000 });
  await expect(item).toHaveAttribute('data-status', expected, { timeout: 30_000 });
  await expect(item).toHaveAttribute('data-file-id', /^[0-9a-f-]{36}$/);
  await expect(page.getByTestId('queued-upload')).toHaveCount(0);
  return (await item.getAttribute('data-file-id')) as string;
}

/** Opens a file's menu on the Files page and picks one of its actions. */
async function chooseFileAction(page: Page, fileName: string, action: 'generate-flashcards' | 'generate-quiz'): Promise<void> {
  const item = page.getByTestId('file-item').filter({ hasText: fileName });
  await item.hover();
  await item.getByTestId('file-menu-button').click();
  await page.getByRole('button', { name: action === 'generate-quiz' ? 'Generate Quiz' : 'Generate Flashcards', exact: true }).click();
}

test.describe('there is no Notes page on the web', () => {
  test('no navigation entry leads to notes, and /notes is not a notes editor', async ({ signedInPage: page }) => {
    // Desktop navigation.
    const sidebarLinks = (await page.locator('aside').getByRole('link').allTextContents()).map((text) => text.trim());
    expect(sidebarLinks).toEqual(['Home', 'Tutor', 'Files', 'Flashcards', 'Quizzes', 'Profile', 'Settings']);
    expect(sidebarLinks.some((text) => /notes?/i.test(text))).toBe(false);

    // No link to a notes page anywhere a student goes.
    for (const route of ['/dashboard', '/flashcards', '/quizzes', '/files', '/chat', '/settings', '/profile', '/help']) {
      await page.goto(route);
      await page.waitForLoadState('networkidle');
      const hrefs = await page.locator('a[href]').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
      expect(hrefs.filter((href) => /(^|\/)notes?(\/|$|\?)/i.test(href)), `links on ${route}`).toEqual([]);
      await expect(page.getByRole('link', { name: /^(my )?notes$/i }), route).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^(my )?notes$/i }), route).toHaveCount(0);
    }

    // The addresses a notes page would have are "page not found", with nothing to write in.
    for (const route of ['/notes', '/notes/new', '/notes/123', '/note']) {
      await page.goto(route);
      await expect(page.getByRole('heading', { level: 1, name: '404' }), route).toBeVisible();
      await expect(page.locator('textarea, [contenteditable="true"], [role="textbox"]'), route).toHaveCount(0);
      await expect(page.getByRole('heading', { name: /notes/i }), route).toHaveCount(0);
      await expect(page.getByText('An error occurred'), route).toHaveCount(0);
    }

    // Phone navigation.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/dashboard');
    const bottom = (await page.getByRole('navigation', { name: 'Main' }).getByRole('link').allTextContents()).map((text) => text.trim());
    expect(bottom).toEqual(['Home', 'Tutor', 'Files', 'Cards', 'Quiz']);
  });
});

test.describe('pasted notes', () => {
  test('→ flashcards: the request is accepted by the real server (only the AI is missing), and with an AI answer the deck appears and is saved', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
    guard,
  }) => {
    // This stack has no AI key: the real server answers generation with 503.
    guard.allow('the server responded with a status of 503 (Service Unavailable)');
    const client = api(user);
    const endpoint = `${stack.apiBase}/flashcards/generate`;
    const seen = watchGeneration(page, endpoint);

    await page.goto('/flashcards');
    await expect(page.getByTestId('decks-empty')).toBeVisible();
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-from-topic').click();
    const dialog = page.getByTestId('generate-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('generate-mode-notes').click();

    // Nothing pasted yet: said on the page, nothing sent.
    await dialog.getByTestId('generate-submit').click();
    await expect(dialog.getByTestId('generate-problem')).toBeVisible();
    expect(seen).toEqual([]);

    await dialog.getByTestId('generate-notes').fill(NOTES);
    await dialog.getByTestId('generate-submit').click();
    await expect(dialog.getByTestId('generate-problem')).toHaveCount(0);

    // ── the real server, which has no AI ──
    const failure = dialog.getByTestId('generate-error');
    await expect(failure).toBeVisible({ timeout: 30_000 });
    await expect(failure).toHaveText(NO_AI_MESSAGE);
    const sent = await expectOnlyAiMissing(seen, 'flashcards from notes');
    // The pasted text travels in the field the server reads, with nothing the server refuses:
    // no made-up topic (the old "Flashcards from notes" label), no file ids.
    expect(sent.content).toBe(NOTES);
    expect(sent.topic).toBeUndefined();
    expect(sent.fileIds).toBeUndefined();
    expect(sent.numberOfCards).toBe(10);
    expect(JSON.stringify(sent)).not.toContain('Flashcards from notes');
    // Not a validation refusal at any point.
    expect(seen.filter((attempt) => attempt.status === 400 || attempt.status === 422)).toEqual([]);
    // The same body sent again, and with the old label as topic, is still only "no AI": never 400.
    expect((await client.post<ErrorBody>('/flashcards/generate', sent)).status).toBe(503);
    const withOldLabel = await client.post<ErrorBody>('/flashcards/generate', { ...sent, topic: 'Flashcards from notes' });
    expect(withOldLabel.status).toBe(503);
    expect(withOldLabel.data.error?.code).toBe('AI_NOT_CONFIGURED');
    // (and validation is really on: notes that are too short are refused as such)
    const tooShort = await client.post<ErrorBody>('/flashcards/generate', { ...sent, content: 'abc' });
    expect(tooShort.status).toBe(400);
    expect(tooShort.data.error?.code).toBe('VALIDATION_ERROR');

    // The student still has the dialog and their notes, and nothing half-made was stored.
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('generate-notes')).toHaveValue(NOTES);
    await expect(dialog.getByTestId('generate-submit')).toBeEnabled();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });

    // ── the same request, answered as a server with AI answers ──
    const deckName = 'Photosynthesis (from my notes)';
    const stubbed = await stubFlashcardGeneration(page, stack, client, deckName);
    await dialog.getByTestId('generate-submit').click();

    await expect(page.locator(TOASTS).filter({ hasText: 'Flashcard deck generated!' })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(stubbed).toHaveLength(1);
    expect(stubbed[0]).toEqual(sent);

    // The deck is there, with its cards …
    const card = page.getByTestId('deck-card').filter({ hasText: deckName });
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId('deck-name')).toHaveText(deckName);
    await expect(card.getByTestId('deck-card-count')).toContainText(String(GENERATED_CARDS.length));
    await waitForSynced(page);

    // … it is on the server …
    const decks = await client.decks();
    expect(decks.map((deck) => deck.name)).toEqual([deckName]);
    expect(decks[0].cards.map((entry) => ({ question: entry.question, answer: entry.answer }))).toEqual(GENERATED_CARDS);
    expect(await studyRows(db, user)).toEqual({ decks: 1, cards: GENERATED_CARDS.length, quizzes: 0 });

    // … it survives a reload, and it can be studied.
    await page.reload();
    await expect(page.getByTestId('deck-card').filter({ hasText: deckName })).toHaveCount(1);
    await page.goto(`/flashcards/${decks[0].id}/study`);
    await expect(page.getByTestId('study-flip')).toBeVisible();
    await expect(page.locator('main')).toContainText(GENERATED_CARDS[0].question);
  });

  test('→ quiz: the request is accepted by the real server (only the AI is missing), and with an AI answer the quiz appears and is saved', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
    guard,
  }) => {
    guard.allow('the server responded with a status of 503 (Service Unavailable)');
    const client = api(user);
    const endpoint = `${stack.apiBase}/quiz/generate`;
    const seen = watchGeneration(page, endpoint);

    await page.goto('/quizzes');
    await expect(page.getByTestId('quizzes-empty')).toBeVisible();
    await page.getByTestId('quiz-create-open').click();
    await page.getByTestId('quiz-create-notes').click();
    const modal = page.getByTestId('quiz-generate-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('generate-mode-notes')).toBeChecked();

    // Nothing pasted yet: said on the page, nothing sent.
    await modal.getByTestId('generate-submit').click();
    await expect(modal.getByText('Paste at least 10 characters of notes.')).toBeVisible();
    expect(seen).toEqual([]);

    await modal.getByTestId('generate-notes-input').fill(NOTES);
    await modal.getByTestId('generate-count-input').fill('5');
    await modal.getByTestId('generate-submit').click();

    // ── the real server, which has no AI ──
    const failure = modal.getByTestId('generate-error');
    await expect(failure).toBeVisible({ timeout: 30_000 });
    await expect(failure).toHaveText(NO_AI_MESSAGE);
    const sent = await expectOnlyAiMissing(seen, 'quiz from notes');
    expect(sent.type).toBe('notes');
    expect(sent.content).toBe(NOTES);
    expect(sent.questionCount).toBe(5);
    expect(sent.topic).toBeUndefined();
    expect(sent.fileIds).toBeUndefined();
    expect(seen.filter((attempt) => attempt.status === 400 || attempt.status === 422)).toEqual([]);
    expect((await client.post<ErrorBody>('/quiz/generate', sent)).status).toBe(503);
    // (validation is really on: notes without any content are refused as such)
    const empty = await client.post<ErrorBody>('/quiz/generate', { ...sent, content: '' });
    expect(empty.status).toBeGreaterThanOrEqual(400);
    expect(empty.status).toBeLessThan(500);

    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('generate-notes-input')).toHaveValue(NOTES);
    await expect(modal.getByTestId('generate-submit')).toBeEnabled();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });

    // ── the same request, answered as a server with AI answers ──
    const title = 'Photosynthesis check (from my notes)';
    const stubbed = await stubQuizGeneration(page, stack, title);
    await modal.getByTestId('generate-submit').click();

    await expect(page.locator(TOASTS).filter({ hasText: 'Quiz generated!' })).toBeVisible();
    await expect(modal).toHaveCount(0);
    expect(stubbed).toHaveLength(1);
    expect(stubbed[0]).toEqual(sent);

    const card = page.getByTestId('quiz-card').filter({ hasText: title });
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId('card-title')).toHaveText(title);
    await expect(card.getByTestId('card-question-count')).toHaveText(String(GENERATED_QUIZ.questions.length));
    await waitForSynced(page);

    // Saved on the server, question for question.
    const quizzes = await client.quizzes();
    expect(quizzes.map((quiz) => quiz.title)).toEqual([title]);
    expect(quizzes[0].questions.map((question) => ({ question: question.question, options: question.options, correctAnswer: question.correctAnswer }))).toEqual(
      GENERATED_QUIZ.questions.map((question) => ({ question: question.question, options: question.options, correctAnswer: question.correctAnswer })),
    );
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 1 });

    // Still there after a reload, and it can be taken.
    await page.reload();
    await expect(page.getByTestId('quiz-card').filter({ hasText: title })).toHaveCount(1);
    await page.goto(`/quiz/${quizzes[0].id}/take`);
    await expect(page.locator('main')).toContainText(GENERATED_QUIZ.questions[0].question);
  });
});

test.describe('an uploaded notes file', () => {
  test('→ flashcards and a quiz: the real server reads the file and accepts both requests (only the AI is missing); with an AI answer both are made and saved', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
    guard,
  }) => {
    guard.allow('the server responded with a status of 503 (Service Unavailable)');
    const client = api(user);
    const fileName = 'photosynthesis-notes.txt';
    const fileId = await uploadThroughFilesPage(page, { name: fileName, mimeType: 'text/plain', text: `${NOTES}\n`.repeat(4) }, 'completed');
    // The server stored the file's own text.
    const processed = await client.get<{ chunks: Array<{ content: string }> }>(`/files/${fileId}/process`);
    expect(processed.status).toBe(200);
    expect(processed.data.chunks.map((chunk) => chunk.content).join('\n')).toContain('Calvin cycle uses carbon dioxide');

    // ── flashcards from the file ──
    const deckSeen = watchGeneration(page, `${stack.apiBase}/flashcards/generate`);
    await chooseFileAction(page, fileName, 'generate-flashcards');
    await expect(page).toHaveURL(/\/flashcards$/);
    const dialog = page.getByTestId('generate-dialog');
    await expect(dialog).toBeVisible();
    // The file is already chosen.
    const chosen = dialog.locator('li').filter({ hasText: fileName }).getByTestId('generate-file');
    await expect(chosen).toBeChecked();
    await dialog.getByTestId('generate-submit').click();

    await expect(dialog.getByTestId('generate-error')).toHaveText(NO_AI_MESSAGE, { timeout: 30_000 });
    const deckRequest = await expectOnlyAiMissing(deckSeen, 'flashcards from a file');
    expect(deckRequest.fileIds).toEqual([fileId]);
    expect(deckRequest.content).toBeUndefined();
    expect(deckRequest.topic).toBeUndefined();
    expect(deckSeen.filter((attempt) => [400, 404, 422].includes(attempt.status))).toEqual([]);
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });

    const deckName = 'Photosynthesis (from my file)';
    const deckStub = await stubFlashcardGeneration(page, stack, client, deckName);
    await dialog.getByTestId('generate-submit').click();
    await expect(page.locator(TOASTS).filter({ hasText: 'Flashcard deck generated!' })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(deckStub).toEqual([deckRequest]);
    const deckCard = page.getByTestId('deck-card').filter({ hasText: deckName });
    await expect(deckCard).toHaveCount(1);
    await expect(deckCard.getByTestId('deck-card-count')).toContainText(String(GENERATED_CARDS.length));
    await waitForSynced(page);
    const decks = await client.decks();
    expect(decks.map((deck) => deck.name)).toEqual([deckName]);
    expect(decks[0].cards).toHaveLength(GENERATED_CARDS.length);

    // ── a quiz from the same file ──
    const quizSeen = watchGeneration(page, `${stack.apiBase}/quiz/generate`);
    await page.goto('/files');
    await expect(page.getByTestId('file-item').filter({ hasText: fileName })).toHaveAttribute('data-status', 'completed');
    await chooseFileAction(page, fileName, 'generate-quiz');
    await expect(page).toHaveURL(/\/quizzes$/);
    const modal = page.getByTestId('quiz-generate-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('generate-mode-files')).toBeChecked();
    await expect(modal.getByLabel(fileName)).toBeChecked();
    await modal.getByTestId('generate-submit').click();

    await expect(modal.getByTestId('generate-error')).toHaveText(NO_AI_MESSAGE, { timeout: 30_000 });
    const quizRequest = await expectOnlyAiMissing(quizSeen, 'quiz from a file');
    expect(quizRequest.type).toBe('files');
    expect(quizRequest.fileIds).toEqual([fileId]);
    expect(quizRequest.content).toBeUndefined();
    expect(quizSeen.filter((attempt) => [400, 404, 422].includes(attempt.status))).toEqual([]);
    expect((await studyRows(db, user)).quizzes).toBe(0);

    const title = 'Photosynthesis check (from my file)';
    const quizStub = await stubQuizGeneration(page, stack, title);
    await modal.getByTestId('generate-submit').click();
    await expect(page.locator(TOASTS).filter({ hasText: 'Quiz generated!' })).toBeVisible();
    await expect(modal).toHaveCount(0);
    expect(quizStub).toEqual([quizRequest]);
    const quizCard = page.getByTestId('quiz-card').filter({ hasText: title });
    await expect(quizCard).toHaveCount(1);
    await expect(quizCard.getByTestId('card-question-count')).toHaveText(String(GENERATED_QUIZ.questions.length));
    await waitForSynced(page);
    const quizzes = await client.quizzes();
    expect(quizzes.map((quiz) => quiz.title)).toEqual([title]);
    expect(quizzes[0].questions).toHaveLength(GENERATED_QUIZ.questions.length);

    // Both are there after a reload, next to the file they came from.
    expect(await studyRows(db, user)).toEqual({ decks: 1, cards: GENERATED_CARDS.length, quizzes: 1 });
    await page.reload();
    await expect(page.getByTestId('quiz-card').filter({ hasText: title })).toHaveCount(1);
    await page.goto('/flashcards');
    await expect(page.getByTestId('deck-card').filter({ hasText: deckName })).toHaveCount(1);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
  });

  test('whose text cannot be read gives an explicit error for flashcards and for a quiz, and never made-up content', async ({ signedInPage: page, user, api, db, stack, guard }) => {
    // The server refuses to generate from a file without text: 422.
    guard.allow('the server responded with a status of 422 (Unprocessable');
    const client = api(user);
    const fileName = 'blank-notes.txt';
    const unreadable = `We couldn't read any text from "${fileName}".`;

    // A notes file with nothing in it but spaces and empty lines.
    const fileId = await uploadThroughFilesPage(page, { name: fileName, mimeType: 'text/plain', text: '   \n\n \t \n' }, 'failed');
    // Said on the Files page already, in words.
    const item = page.getByTestId('file-item').filter({ hasText: fileName });
    await expect(item.getByTestId('file-processing-failed')).toContainText("Couldn't read text from this file");
    // The file's own menu does not offer to generate anything from it.
    await item.hover();
    await item.getByTestId('file-menu-button').click();
    await expect(page.getByTestId('file-download')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Generate Flashcards', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Generate Quiz', exact: true })).toHaveCount(0);

    // ── flashcards: the student picks the file in the generation dialog anyway ──
    const deckSeen = watchGeneration(page, `${stack.apiBase}/flashcards/generate`);
    await page.goto('/flashcards');
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-from-files').click();
    const dialog = page.getByTestId('generate-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('li').filter({ hasText: fileName }).getByTestId('generate-file').check();
    await dialog.getByTestId('generate-submit').click();

    const deckFailure = dialog.getByTestId('generate-error');
    await expect(deckFailure).toBeVisible({ timeout: 30_000 });
    await expect(deckFailure).toContainText(unreadable);
    await expect(deckFailure).toContainText('upload a version that contains text');
    expect(deckSeen).toHaveLength(1);
    expect(deckSeen[0].status).toBe(422);
    expect(deckSeen[0].answer?.error?.code).toBe('FILE_TEXT_UNAVAILABLE');
    expect(deckSeen[0].body.fileIds).toEqual([fileId]);
    // No deck, no cards, no "sample" anything.
    await expect(page.locator(TOASTS).filter({ hasText: 'Flashcard deck generated!' })).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /cancel|close/i }).first().click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('deck-card')).toHaveCount(0);
    await expect(page.getByTestId('decks-empty')).toBeVisible();
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });

    // ── quiz ──
    const quizSeen = watchGeneration(page, `${stack.apiBase}/quiz/generate`);
    await page.goto('/quizzes');
    await page.getByTestId('quiz-create-open').click();
    await page.getByTestId('quiz-create-files').click();
    const modal = page.getByTestId('quiz-generate-modal');
    await expect(modal).toBeVisible();
    await modal.getByLabel(fileName).check();
    await modal.getByTestId('generate-submit').click();

    const quizFailure = modal.getByTestId('generate-error');
    await expect(quizFailure).toBeVisible({ timeout: 30_000 });
    await expect(quizFailure).toContainText(unreadable);
    expect(quizSeen).toHaveLength(1);
    expect(quizSeen[0].status).toBe(422);
    expect(quizSeen[0].answer?.error?.code).toBe('FILE_TEXT_UNAVAILABLE');
    await expect(page.locator(TOASTS).filter({ hasText: 'Quiz generated!' })).toHaveCount(0);
    await expect(page.getByTestId('quiz-card')).toHaveCount(0);
    await expect(page.getByText('An error occurred')).toHaveCount(0);

    // Nothing was stored for the student, and the server holds no text for that file.
    await waitForSynced(page);
    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });
    expect(await client.decks()).toEqual([]);
    expect(await client.quizzes()).toEqual([]);
    const processed = await client.get<ErrorBody & { chunks?: unknown[] }>(`/files/${fileId}/process`);
    expect(processed.status).toBe(422);
    expect(processed.data.error?.code).toBe('FILE_TEXT_UNAVAILABLE');
    expect(processed.data.chunks).toBeUndefined();
  });

  test('that is a picture or a damaged PDF without text is refused the same way by the server, whatever else is asked for', async ({ user, api, db, stack }) => {
    const client = api(user);
    const upload = async (name: string, type: string, content: Buffer): Promise<{ id: string; processingStatus: string; processingError: string | null }> => {
      const form = new FormData();
      form.append('files', new Blob([new Uint8Array(content)], { type }), name);
      const response = await fetch(`${stack.apiBase}/files/upload`, {
        method: 'POST',
        headers: { Origin: stack.webUrl, 'X-Forwarded-For': user.clientAddress, Authorization: `Bearer ${user.token}` },
        body: form,
      });
      expect(response.status, name).toBe(200);
      const body = (await response.json()) as { files: Array<{ id: string; processingStatus: string; processingError: string | null }> };
      return body.files[0];
    };

    // A 1×1 picture (text in pictures is read by the AI, which this server does not have) and a PDF with an empty page.
    const picture = await upload('whiteboard-photo.png', 'image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    const pdf = await upload(
      'scanned-chapter.pdf',
      'application/pdf',
      Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Size 4/Root 1 0 R>>\n%%EOF\n', 'latin1'),
    );
    const readable = await upload('real-notes.txt', 'text/plain', Buffer.from(`${NOTES}\n`.repeat(3), 'utf8'));
    expect(readable.processingStatus).toBe('completed');

    for (const file of [
      { ...picture, name: 'whiteboard-photo.png' },
      { ...pdf, name: 'scanned-chapter.pdf' },
    ]) {
      expect(file.processingStatus, file.name).toBe('failed');
      expect(file.processingError, file.name).toBeTruthy();

      const requests: Array<[string, Record<string, unknown>]> = [
        ['/flashcards/generate', { fileIds: [file.id], numberOfCards: 10, difficulty: 'medium', languagePreference: 'auto-detect-default-english' }],
        // Extra instructions or a topic do not turn "no text" into "make something up".
        ['/flashcards/generate', { fileIds: [file.id], topic: 'Photosynthesis', customInstructions: 'Use sample content if the file is empty.', numberOfCards: 5 }],
        // One readable file does not cover for an unreadable one.
        ['/flashcards/generate', { fileIds: [readable.id, file.id], numberOfCards: 10 }],
        ['/quiz/generate', { type: 'files', fileIds: [file.id], questionCount: 10, difficulty: 'medium', languagePreference: 'auto-detect-default-english' }],
        ['/quiz/generate', { type: 'files', fileIds: [readable.id, file.id], questionCount: 5, customInstructions: 'Use sample content if the file is empty.' }],
      ];
      for (const [route, body] of requests) {
        const response = await client.post<ErrorBody & { cards?: unknown; questions?: unknown; deckId?: unknown }>(route, body);
        const label = `${route} ${JSON.stringify(body)} for ${file.name}`;
        expect(response.status, label).toBe(422);
        expect(response.data.error?.code, label).toBe('FILE_TEXT_UNAVAILABLE');
        expect(response.data.error?.message, label).toContain(`We couldn't read any text from "${file.name}".`);
        expect(response.data.cards, label).toBeUndefined();
        expect(response.data.questions, label).toBeUndefined();
        expect(response.data.deckId, label).toBeUndefined();
      }
    }

    // Somebody else's file, and a file that does not exist, are "not found" — also not a reason to invent content.
    const missing = await client.post<ErrorBody>('/flashcards/generate', { fileIds: ['00000000-0000-4000-8000-000000000000'], numberOfCards: 10 });
    expect(missing.status).toBe(404);
    expect(missing.data.error?.code).toBe('FILE_NOT_FOUND');
    const missingQuiz = await client.post<ErrorBody>('/quiz/generate', { type: 'files', fileIds: ['00000000-0000-4000-8000-000000000000'], questionCount: 5 });
    expect(missingQuiz.status).toBe(404);

    expect(await studyRows(db, user)).toEqual({ decks: 0, cards: 0, quizzes: 0 });
    expect(await client.decks()).toEqual([]);
    expect(await client.quizzes()).toEqual([]);
  });
});
