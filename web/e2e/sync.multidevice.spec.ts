import type { Page } from '@playwright/test';
import { test, expect, goOffline, goOnline, waitForSynced, type ApiClient } from './support/fixtures';
import {
  addCardInEditor,
  addDeckTag,
  editRow,
  editorCards,
  editorOrder,
  expectCleanHeader,
  expectEditorSaved,
  expectNoConflictPrompt,
  expectUnsent,
  openDeckEditor,
  openQuizEditor,
  renameDeckInEditor,
  serverConflicts,
  serverItem,
  syncNow,
  typeInCard,
  typeInQuizField,
  unsentOps,
  type DeviceUnderTest,
} from './sync.helpers';

/** Each device comes back online in turn and sends what it has; then every device fetches the others' work. */
async function reconnectOneAfterAnother(devices: DeviceUnderTest[]): Promise<void> {
  for (const device of devices) {
    await goOnline(device.context);
    await waitForSynced(device.page);
  }
  for (const device of devices) await syncNow(device.page);
}

/** Nothing asks to be reviewed: not in Flashcards, not in Quizzes, not on Home, not in the header. */
async function expectNoPromptAnywhere(page: Page, client: ApiClient): Promise<void> {
  for (const [route, marker] of [
    ['/flashcards', 'flashcards-page'],
    ['/quizzes', 'quizzes-page'],
    ['/dashboard', 'dashboard-page'],
  ] as const) {
    await page.goto(route);
    await expect(page.getByTestId(marker)).toBeVisible();
    await waitForSynced(page);
    await expectNoConflictPrompt(page);
    await expectCleanHeader(page);
  }
  expect(await serverConflicts(client)).toEqual([]);
}

const deckCard = (page: Page, deckId: string) => page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
const quizCard = (page: Page, quizId: string) => page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);
const questionRow = (page: Page, questionId: string) => page.locator(`[data-testid="edit-row"][data-question-id="${questionId}"]`);

test.describe('edits from several devices that do not collide are merged without asking', () => {
  test('two devices: one rewrites a card\'s question while the other, offline, rewrites its answer — both edits survive', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
    db,
  }) => {
    const client = api(user);
    const deck = await client.seedDeck({ name: 'Photosynthesis', cards: [{ question: 'Where does it happen?', answer: 'In the leaf' }] });
    const [cardId] = deck.cardIds;
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);

    await openDeckEditor(a.page, deck.id);
    await openDeckEditor(b.page, deck.id);
    await goOffline(b.context);

    await typeInCard(a.page, cardId, 'question', 'Where does photosynthesis take place?');
    await waitForSynced(a.page);
    expect((await serverItem(client, 'card', cardId)).data).toMatchObject({ question: 'Where does photosynthesis take place?', answer: 'In the leaf' });

    await typeInCard(b.page, cardId, 'answer', 'In the chloroplasts');
    await expectUnsent(b.page, 1);
    await goOnline(b.context);
    await waitForSynced(b.page);
    await syncNow(a.page);
    await syncNow(b.page);

    const merged = { question: 'Where does photosynthesis take place?', answer: 'In the chloroplasts' };
    for (const { page } of [a, b]) {
      // In the editor that was open all along …
      await expect(editRow(page, cardId).getByTestId('card-question-input')).toHaveValue(merged.question);
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(merged.answer);
      await expectEditorSaved(page);
    }
    expect((await serverItem(client, 'card', cardId)).data).toMatchObject(merged);

    for (const { page } of [a, b]) {
      await expectNoPromptAnywhere(page, client);
      // … and when the deck is opened again.
      await openDeckEditor(page, deck.id);
      expect(await editorCards(page)).toEqual([{ id: cardId, ...merged }]);
      await waitForSynced(page);
    }
    expect((await serverItem(client, 'card', cardId)).data).toMatchObject(merged);
    expect(await db.query('SELECT id FROM sync_conflicts WHERE user_id = $1::uuid', [user.id])).toEqual([]);
    expect(await db.query('SELECT id FROM sync_history WHERE user_id = $1::uuid', [user.id])).toEqual([]);
  });

  test('three devices: a rename, a new card, and an edit plus tag changes all end up on every device and the server', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Plant cells',
      tags: ['biology', 'draft'],
      cards: [
        { question: 'What gives leaves their colour?', answer: 'Chlorophyll' },
        { question: 'What surrounds a plant cell?', answer: 'A wall' },
      ],
    });
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const c = await newDevice(user);
    const devices = [a, b, c];

    for (const device of devices) await openDeckEditor(device.page, deck.id);
    for (const device of devices) await goOffline(device.context);

    // A: a new name and one more tag.
    await renameDeckInEditor(a.page, 'Plant cells — chapter 3');
    await addDeckTag(a.page, 'chapter-3');
    // B: a third card.
    const newCardId = await addCardInEditor(b.page, 'Where is starch stored?', 'In amyloplasts');
    // C: a better answer for the second card, one tag removed, one added.
    await typeInCard(c.page, deck.cardIds[1], 'answer', 'A cell wall made of cellulose');
    await c.page.getByRole('button', { name: 'Remove tag draft' }).click();
    await expect(c.page.getByTestId('deck-tags-input-chip')).toHaveCount(1);
    await addDeckTag(c.page, 'exam');

    for (const device of devices) expect((await unsentOps(device.page)).length).toBeGreaterThan(0);
    await reconnectOneAfterAnother(devices);

    const expectedCards = [
      { id: deck.cardIds[0], question: 'What gives leaves their colour?', answer: 'Chlorophyll' },
      { id: deck.cardIds[1], question: 'What surrounds a plant cell?', answer: 'A cell wall made of cellulose' },
      { id: newCardId, question: 'Where is starch stored?', answer: 'In amyloplasts' },
    ];
    const expectedTags = ['biology', 'chapter-3', 'exam'];

    const checkDevice = async (page: Page) => {
      await expect(page.getByTestId('deck-name-input')).toHaveValue('Plant cells — chapter 3');
      await expect(page.getByTestId('edit-row')).toHaveCount(3);
      await expect.poll(() => editorCards(page)).toEqual(expectedCards);
      await expect
        .poll(async () => (await page.getByTestId('deck-tags-input-chip').allInnerTexts()).map((text) => text.trim()).sort())
        .toEqual(expectedTags);
    };
    const checkServer = async () => {
      const [serverDeck] = await client.decks();
      expect(serverDeck.name).toBe('Plant cells — chapter 3');
      expect([...(serverDeck.data.tags as string[])].sort()).toEqual(expectedTags);
      expect(serverDeck.cards.map(({ id, question, answer }) => ({ id, question, answer }))).toEqual(expectedCards);
      expect(await client.decks()).toHaveLength(1);
    };

    for (const { page } of devices) await checkDevice(page);
    await checkServer();

    for (const { page } of devices) {
      await expectNoPromptAnywhere(page, client);
      await page.goto('/flashcards');
      await expect(deckCard(page, deck.id).getByTestId('deck-name')).toHaveText('Plant cells — chapter 3');
      await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText('3 cards');
      await openDeckEditor(page, deck.id);
      await checkDevice(page);
      await waitForSynced(page);
    }
    // Opening the editors again sent nothing that undid another device's work.
    await checkServer();
  });

  test('a reorder on one device, a new card on a second and a deleted card on a third converge to one order with nothing lost or duplicated', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Planets',
      cards: [
        { question: 'First planet', answer: 'Mercury' },
        { question: 'Second planet', answer: 'Venus' },
        { question: 'Third planet', answer: 'Earth' },
        { question: 'Fourth planet', answer: 'Mars' },
      ],
    });
    const [mercury, venus, earth, mars] = deck.cardIds;
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const c = await newDevice(user);
    const devices = [a, b, c];

    for (const device of devices) await openDeckEditor(device.page, deck.id);
    for (const device of devices) await goOffline(device.context);

    // A moves Mercury below Venus.
    await editRow(a.page, mercury).getByTestId('row-down').click();
    await expect.poll(() => editorOrder(a.page)).toEqual([venus, mercury, earth, mars]);
    await expectEditorSaved(a.page);
    // B adds Jupiter at the end.
    const jupiter = await addCardInEditor(b.page, 'Fifth planet', 'Jupiter');
    // C deletes Mars.
    await editRow(c.page, mars).getByTestId('row-remove').click();
    await expect(editRow(c.page, mars)).toHaveCount(0);
    await expectEditorSaved(c.page);

    await reconnectOneAfterAnother(devices);

    const expectedOrder = [venus, mercury, earth, jupiter];
    const expectedAnswers = ['Venus', 'Mercury', 'Earth', 'Jupiter'];

    const [serverDeck] = await client.decks();
    expect(serverDeck.cards.map((card) => card.id)).toEqual(expectedOrder);
    expect(serverDeck.cards.map((card) => card.answer)).toEqual(expectedAnswers);
    expect((await serverItem(client, 'card', mars)).deleted).toBe(true);

    for (const { page } of devices) {
      await expect.poll(() => editorOrder(page)).toEqual(expectedOrder);
      expect((await editorCards(page)).map((card) => card.answer)).toEqual(expectedAnswers);
    }
    for (const { page } of devices) {
      await expectNoPromptAnywhere(page, client);
      await openDeckEditor(page, deck.id);
      await expect.poll(() => editorOrder(page)).toEqual(expectedOrder);
      await waitForSynced(page);
    }
    const [after] = await client.decks();
    expect(after.cards.map((card) => card.id)).toEqual(expectedOrder);
  });

  test('a quiz: question 1 reworded on one device, question 2\'s options changed on a second, title and tags on a third — merged silently', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const quiz = await client.seedQuiz({
      title: 'Capitals',
      questions: [
        { question: 'Capital of Norway?', options: ['Oslo', 'Bergen', 'Tromso', 'Narvik'], correctAnswer: 0 },
        { question: 'Capital of Peru?', options: ['Cusco', 'Lima', 'Quito', 'Arequipa'], correctAnswer: 1 },
      ],
    });
    const [q1, q2] = quiz.questionIds;
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const c = await newDevice(user);
    const devices = [a, b, c];

    for (const device of devices) await openQuizEditor(device.page, quiz.id);
    for (const device of devices) await goOffline(device.context);

    await typeInQuizField(a.page, questionRow(a.page, q1).getByTestId('question-text-input'), 'What is the capital of Norway?');
    await typeInQuizField(b.page, questionRow(b.page, q2).getByTestId('option-input').nth(2), 'Trujillo');
    await typeInQuizField(c.page, c.page.getByTestId('quiz-title-input'), 'World capitals');
    await c.page.getByTestId('quiz-tags-input').fill('geography');
    await c.page.getByTestId('quiz-tags-input').press('Enter');
    await expect(c.page.getByTestId('tag-chip')).toHaveText(['geography']);
    await expectEditorSaved(c.page);

    for (const device of devices) expect((await unsentOps(device.page)).length).toBeGreaterThan(0);
    await reconnectOneAfterAnother(devices);

    const checkServer = async () => {
      const [serverQuiz] = await client.quizzes();
      expect(serverQuiz.title).toBe('World capitals');
      expect(serverQuiz.data.tags).toEqual(['geography']);
      expect(serverQuiz.questions.map(({ id, question, options, correctAnswer }) => ({ id, question, options, correctAnswer }))).toEqual([
        { id: q1, question: 'What is the capital of Norway?', options: ['Oslo', 'Bergen', 'Tromso', 'Narvik'], correctAnswer: 0 },
        { id: q2, question: 'Capital of Peru?', options: ['Cusco', 'Lima', 'Trujillo', 'Arequipa'], correctAnswer: 1 },
      ]);
    };
    const checkDevice = async (page: Page) => {
      await expect(page.getByTestId('quiz-title-input')).toHaveValue('World capitals');
      await expect(page.getByTestId('tag-chip')).toHaveText(['geography']);
      await expect(questionRow(page, q1).getByTestId('question-text-input')).toHaveValue('What is the capital of Norway?');
      await expect(questionRow(page, q2).getByTestId('question-text-input')).toHaveValue('Capital of Peru?');
      await expect(questionRow(page, q2).getByTestId('option-input').nth(2)).toHaveValue('Trujillo');
      await expect(questionRow(page, q2).getByTestId('option-input').nth(1)).toHaveValue('Lima');
      await expect(page.getByTestId('edit-row')).toHaveCount(2);
    };

    await checkServer();
    for (const { page } of devices) await checkDevice(page);

    for (const { page } of devices) {
      await expectNoPromptAnywhere(page, client);
      await page.goto('/quizzes');
      await expect(quizCard(page, quiz.id).getByTestId('card-title')).toHaveText('World capitals');
      await expect(quizCard(page, quiz.id).getByTestId('card-conflict')).toHaveCount(0);
      await openQuizEditor(page, quiz.id);
      await checkDevice(page);
      await expectEditorSaved(page);
      await waitForSynced(page);
    }
    await checkServer();
  });

  test('the same edit made on two devices is not a conflict', async ({ signedInPage: pageA, user, api, newDevice, db }) => {
    const client = api(user);
    const deck = await client.seedDeck({ name: 'Spelling', cards: [{ question: 'Colour (US spelling)', answer: 'colr' }] });
    const quiz = await client.seedQuiz({ title: 'Speling quiz' });
    const [cardId] = deck.cardIds;
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const devices = [a, b];

    // Both notice the same two typos while apart and fix them the same way.
    for (const device of devices) await openDeckEditor(device.page, deck.id);
    for (const device of devices) await goOffline(device.context);
    for (const { page } of devices) {
      await typeInCard(page, cardId, 'answer', 'color');
      await page.getByTestId('edit-done').click();
      await expect(page.getByTestId('flashcards-page')).toBeVisible();
      await page.locator('aside').getByRole('link', { name: 'Quizzes' }).click();
      await quizCard(page, quiz.id).getByTestId('card-edit').click();
      await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
      await typeInQuizField(page, page.getByTestId('quiz-title-input'), 'Spelling quiz');
      await expectUnsent(page, 2);
    }

    await reconnectOneAfterAnother(devices);

    expect((await serverItem(client, 'card', cardId)).data.answer).toBe('color');
    expect((await serverItem(client, 'quiz', quiz.id)).data.title).toBe('Spelling quiz');
    expect(await db.query('SELECT id FROM sync_conflicts WHERE user_id = $1::uuid', [user.id])).toEqual([]);
    for (const { page } of devices) {
      await expectNoPromptAnywhere(page, client);
      await openDeckEditor(page, deck.id);
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue('color');
      await page.goto('/quizzes');
      await expect(quizCard(page, quiz.id).getByTestId('card-title')).toHaveText('Spelling quiz');
    }
  });

  test('a deck made offline on one device and a deck and a quiz made offline on another all exist afterwards, once each', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
    db,
  }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const devices = [a, b];

    const createDeck = async (page: Page, name: string, question: string, answer: string) => {
      await page.getByTestId('deck-create').click();
      await page.getByTestId('create-manual').click();
      await expect(page.getByTestId('deck-create-page')).toBeVisible();
      await page.getByTestId('deck-name-input').fill(name);
      const row = page.getByTestId('create-row').first();
      await row.getByTestId('card-question-input').fill(question);
      await row.getByTestId('card-answer-input').fill(answer);
      await page.getByTestId('create-deck-save').click();
      await expect(page.getByTestId('deck-card').filter({ hasText: name })).toBeVisible();
    };

    for (const device of devices) {
      await device.page.goto('/flashcards');
      await expect(device.page.getByTestId('decks-empty')).toBeVisible();
    }
    for (const device of devices) await goOffline(device.context);

    // Both pick the same name: they are still two decks.
    await createDeck(a.page, 'Revision notes', 'Made on', 'the laptop');
    await createDeck(b.page, 'Revision notes', 'Made on', 'the tablet');

    await b.page.locator('aside').getByRole('link', { name: 'Quizzes' }).click();
    await b.page.getByTestId('quiz-create-open').click();
    await b.page.getByTestId('quiz-create-manual').click();
    await expect(b.page.getByTestId('quiz-create-page')).toBeVisible();
    await b.page.getByTestId('quiz-title-input').fill('Tablet quiz');
    const question = b.page.getByTestId('edit-row').first();
    await question.getByTestId('question-text-input').fill('2 + 3 = ?');
    for (const [index, option] of ['4', '5', '6', '7'].entries()) {
      if ((await question.getByTestId('option-row').count()) <= index) await question.getByTestId('option-add').click();
      await question.getByTestId('option-row').nth(index).getByTestId('option-input').fill(option);
    }
    await question.getByTestId('option-row').nth(1).getByTestId('option-correct').check();
    await b.page.getByTestId('create-quiz-save').click();
    await expect(b.page.getByTestId('quiz-card').filter({ hasText: 'Tablet quiz' })).toBeVisible();

    expect(await client.decks()).toEqual([]);
    await reconnectOneAfterAnother(devices);

    const decks = await client.decks();
    expect(decks.map((deck) => deck.name)).toEqual(['Revision notes', 'Revision notes']);
    expect(decks.map((deck) => deck.cards.map((card) => card.answer)).flat().sort()).toEqual(['the laptop', 'the tablet']);
    expect(new Set(decks.map((deck) => deck.id)).size).toBe(2);
    const quizzes = await client.quizzes();
    expect(quizzes.map((quiz) => quiz.title)).toEqual(['Tablet quiz']);
    expect(quizzes[0].questions).toHaveLength(1);
    expect(quizzes[0].questions[0]).toMatchObject({ question: '2 + 3 = ?', options: ['4', '5', '6', '7'], correctAnswer: 1 });

    const counts = await db.one<{ decks: string; cards: string; quizzes: string }>(
      `SELECT (SELECT count(*) FROM flashcard_decks WHERE user_id = $1::uuid) AS decks,
              (SELECT count(*) FROM flashcards f JOIN flashcard_decks d ON d.id = f.deck_id WHERE d.user_id = $1::uuid) AS cards,
              (SELECT count(*) FROM quizzes WHERE user_id = $1::uuid) AS quizzes`,
      [user.id],
    );
    expect(counts).toEqual({ decks: '2', cards: '2', quizzes: '1' });

    for (const { page } of devices) {
      await expectNoPromptAnywhere(page, client);
      await page.goto('/flashcards');
      await expect(page.getByTestId('deck-card')).toHaveCount(2);
      for (const deck of decks) await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText('1 card');
      await page.goto('/quizzes');
      await expect(page.getByTestId('quiz-card')).toHaveCount(1);
      await expect(quizCard(page, quizzes[0].id).getByTestId('card-title')).toHaveText('Tablet quiz');
    }
  });

  test('reviews made on two devices while apart, on different cards, both count', async ({ signedInPage: pageA, user, api, newDevice, db }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const french = await client.seedDeck({ name: 'French', cards: [{ question: 'chat', answer: 'cat' }] });
    const german = await client.seedDeck({ name: 'German', cards: [{ question: 'Hund', answer: 'dog' }] });
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user);
    const devices = [a, b];

    const study = async (page: Page, deckId: string, cardId: string, rating: 3 | 5) => {
      await deckCard(page, deckId).getByTestId('card-start').click();
      await expect(page.getByTestId('study-session')).toBeVisible();
      await expect(page.getByTestId('study-card')).toHaveAttribute('data-card-id', cardId);
      await page.getByTestId('study-flip').first().click();
      await page.getByTestId(`study-rate-${rating}`).click();
      await expect(page.getByTestId('study-complete')).toBeVisible();
    };

    for (const { page } of devices) {
      await page.goto('/flashcards');
      await expect(page.getByTestId('deck-card')).toHaveCount(2);
      await expect(deckCard(page, french.id).getByTestId('deck-due')).toHaveAttribute('data-due', '1');
    }
    for (const device of devices) await goOffline(device.context);

    await study(a.page, french.id, french.cardIds[0], 5);
    await study(b.page, german.id, german.cardIds[0], 3);
    // One review and one finished session each, still on the devices.
    for (const { page } of devices) expect((await unsentOps(page)).map((op) => op.kind).sort()).toEqual(['flashcard_session', 'review']);
    expect(await db.query('SELECT id FROM flashcard_review_log WHERE user_id = $1::uuid', [user.id])).toEqual([]);

    await reconnectOneAfterAnother(devices);

    const log = await db.query<{ card_id: string; quality: number }>(
      'SELECT card_id, quality FROM flashcard_review_log WHERE user_id = $1::uuid ORDER BY quality',
      [user.id],
    );
    expect(log).toEqual([
      { card_id: german.cardIds[0], quality: 3 },
      { card_id: french.cardIds[0], quality: 5 },
    ]);
    for (const cardId of [french.cardIds[0], german.cardIds[0]]) {
      const card = await serverItem(client, 'card', cardId);
      expect(card.data.repetitions, 'the review moved the schedule on').toBe(1);
      expect(card.data.lastReviewed).toBeTruthy();
      expect(new Date(String(card.data.nextDue)).getTime()).toBeGreaterThan(Date.now());
    }

    // Each device now knows about the other's review: nothing is due any more.
    for (const { page } of devices) {
      await page.goto('/flashcards');
      for (const deck of [french, german]) {
        await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveAttribute('data-due', '0');
        await expect(deckCard(page, deck.id).getByTestId('deck-due')).toHaveText('All caught up');
      }
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
    expect(await serverConflicts(client)).toEqual([]);
  });

  test('a device that was offline through many changes catches up by itself on reconnect; every header ends at "All changes saved"', async ({
    signedInPage: pageA,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(120_000);
    const client = api(user);
    const deck = await client.seedDeck({
      name: 'Chemistry',
      cards: [
        { question: 'H', answer: 'Hydrogen' },
        { question: 'He', answer: 'Helium' },
        { question: 'Li', answer: 'Lithium' },
      ],
    });
    const quiz = await client.seedQuiz({ title: 'Elements quiz' });
    const a: DeviceUnderTest = { context: pageA.context(), page: pageA };
    const b = await newDevice(user, { route: '/flashcards' });
    await expect(deckCard(b.page, deck.id).getByTestId('deck-card-count')).toHaveText('3 cards');

    // ── B loses its connection and makes one small edit of its own ──
    await goOffline(b.context);
    await expect(b.page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    await deckCard(b.page, deck.id).getByTestId('card-edit').click();
    await expect(b.page.getByTestId('deck-edit-page')).toBeVisible();
    await typeInCard(b.page, deck.cardIds[2], 'answer', 'Lithium (an alkali metal)');
    await b.page.getByTestId('edit-done').click();
    await expect(b.page.getByTestId('flashcards-page')).toBeVisible();
    await expect(deckCard(b.page, deck.id).getByTestId('deck-pending')).toBeVisible();

    // ── meanwhile, a lot happens elsewhere ──
    await openDeckEditor(a.page, deck.id);
    await renameDeckInEditor(a.page, 'Chemistry — the elements');
    await typeInCard(a.page, deck.cardIds[0], 'answer', 'Hydrogen (Z = 1)');
    await editRow(a.page, deck.cardIds[1]).getByTestId('row-remove').click();
    await expect(editRow(a.page, deck.cardIds[1])).toHaveCount(0);
    const beryllium = await addCardInEditor(a.page, 'Be', 'Beryllium');
    await addDeckTag(a.page, 'periodic-table');
    await openQuizEditor(a.page, quiz.id);
    await typeInQuizField(a.page, a.page.getByTestId('quiz-title-input'), 'Elements quiz (updated)');
    await waitForSynced(a.page);

    // A phone adds two more decks, one of them big, and a quiz.
    const phone = api(user, { deviceId: `phone-${user.id}`, deviceLabel: 'Phone' });
    const big = await phone.seedDeck({
      name: 'Periodic table (all)',
      cards: Array.from({ length: 60 }, (_, index) => ({ question: `Element ${index + 1}`, answer: `Answer ${index + 1}` })),
    });
    const small = await phone.seedDeck({ name: 'Noble gases', cards: [{ question: 'Ne', answer: 'Neon' }] });
    const phoneQuiz = await phone.seedQuiz({ title: 'Made on the phone' });

    // ── the connection returns: nothing is pressed, nothing is reloaded ──
    await goOnline(b.context);
    await expect(deckCard(b.page, big.id).getByTestId('deck-card-count')).toHaveText('60 cards');
    await expect(deckCard(b.page, small.id).getByTestId('deck-card-count')).toHaveText('1 card');
    await expect(deckCard(b.page, deck.id).getByTestId('deck-name')).toHaveText('Chemistry — the elements');
    await expect(deckCard(b.page, deck.id).getByTestId('deck-card-count')).toHaveText('3 cards');
    await expect(deckCard(b.page, deck.id).getByTestId('deck-pending')).toHaveCount(0);
    await waitForSynced(b.page);
    await expectCleanHeader(b.page);
    await expectNoConflictPrompt(b.page);

    const expectedCards = [
      { id: deck.cardIds[0], question: 'H', answer: 'Hydrogen (Z = 1)' },
      { id: deck.cardIds[2], question: 'Li', answer: 'Lithium (an alkali metal)' },
      { id: beryllium, question: 'Be', answer: 'Beryllium' },
    ];
    const serverDeck = (await client.decks()).find((entry) => entry.id === deck.id);
    expect(serverDeck?.cards.map(({ id, question, answer }) => ({ id, question, answer }))).toEqual(expectedCards);
    expect(serverDeck?.data.tags).toEqual(['periodic-table']);

    // Still without a reload: the deck opens with everything merged …
    await deckCard(b.page, deck.id).getByTestId('card-edit').click();
    await expect(b.page.getByTestId('deck-edit-page')).toBeVisible();
    await expect.poll(() => editorCards(b.page)).toEqual(expectedCards);
    await expect(b.page.getByTestId('deck-tags-input-chip')).toHaveText(['periodic-table']);
    // … and the quizzes are there.
    await b.page.locator('aside').getByRole('link', { name: 'Quizzes' }).click();
    await expect(quizCard(b.page, quiz.id).getByTestId('card-title')).toHaveText('Elements quiz (updated)');
    await expect(quizCard(b.page, phoneQuiz.id).getByTestId('card-title')).toHaveText('Made on the phone');
    await expectCleanHeader(b.page);

    // A gets B's one edit the same way, and ends at "saved" too.
    await syncNow(a.page);
    await openDeckEditor(a.page, deck.id);
    await expect.poll(() => editorCards(a.page)).toEqual(expectedCards);
    await expectCleanHeader(a.page);
    await expectNoPromptAnywhere(a.page, client);
    await expectNoPromptAnywhere(b.page, client);
  });
});
