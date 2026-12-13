import { test, expect, returnToTab, waitForSynced } from './support/fixtures';

test.describe('what a student makes reaches the server and their other devices by itself', () => {
  test('a deck and a quiz made in the app arrive on the server and on a second device', async ({ signedInPage: page, user, api, db, newDevice }) => {
    const deckName = `Cell biology ${Date.now().toString(36)}`;
    const quizTitle = `Capitals ${Date.now().toString(36)}`;

    // A second device of the same student is already open, with nothing on it yet.
    const other = await newDevice(user, { route: '/flashcards' });
    await expect(other.page.getByTestId('decks-empty')).toBeVisible();

    // ── a deck with two cards, typed in ──
    await page.goto('/flashcards');
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-manual').click();
    await expect(page.getByTestId('deck-create-page')).toBeVisible();
    await page.getByTestId('deck-name-input').fill(deckName);
    const cards = [
      { question: 'What is the powerhouse of the cell?', answer: 'The mitochondrion' },
      { question: 'What holds the genetic material?', answer: 'The nucleus' },
    ];
    for (const [index, card] of cards.entries()) {
      if ((await page.getByTestId('create-row').count()) <= index) await page.getByTestId('create-add-card').click();
      const row = page.getByTestId('create-row').nth(index);
      await row.getByTestId('card-question-input').fill(card.question);
      await row.getByTestId('card-answer-input').fill(card.answer);
    }
    await page.getByTestId('create-deck-save').click();
    await expect(page).toHaveURL(/\/flashcards$/);
    await expect(page.getByTestId('deck-card').filter({ hasText: deckName })).toBeVisible();

    // ── a quiz with one question, typed in ──
    await page.goto('/quizzes');
    await page.getByTestId('quiz-create-open').click();
    await page.getByTestId('quiz-create-manual').click();
    await expect(page.getByTestId('quiz-create-page')).toBeVisible();
    await page.getByTestId('quiz-title-input').fill(quizTitle);
    const question = page.getByTestId('edit-row').first();
    await question.getByTestId('question-text-input').fill('What is the capital of Norway?');
    const options = ['Oslo', 'Bergen', 'Stockholm', 'Helsinki'];
    for (const [index, option] of options.entries()) {
      if ((await question.getByTestId('option-row').count()) <= index) await question.getByTestId('option-add').click();
      await question.getByTestId('option-row').nth(index).getByTestId('option-input').fill(option);
    }
    await question.getByTestId('option-row').nth(0).getByTestId('option-correct').check();
    await page.getByTestId('create-quiz-save').click();
    await expect(page).toHaveURL(/\/quizzes$/);
    await expect(page.getByTestId('quiz-card').filter({ hasText: quizTitle })).toBeVisible();

    // ── nothing was pressed to sync; the header says when it is done ──
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');

    // ── the server really has it ──
    const decks = await api(user).decks();
    expect(decks).toHaveLength(1);
    expect(decks[0].name).toBe(deckName);
    expect(decks[0].cards.map(({ question, answer }) => ({ question, answer }))).toEqual(cards);

    const quizzes = await api(user).quizzes();
    expect(quizzes).toHaveLength(1);
    expect(quizzes[0].title).toBe(quizTitle);
    expect(quizzes[0].questions).toHaveLength(1);
    expect(quizzes[0].questions[0]).toMatchObject({ question: 'What is the capital of Norway?', options, correctAnswer: 0 });

    const counts = await db.one<{ decks: string; cards: string; quizzes: string }>(
      `SELECT (SELECT count(*) FROM flashcard_decks WHERE user_id = $1::uuid) AS decks,
              (SELECT count(*) FROM flashcards f JOIN flashcard_decks d ON d.id = f.deck_id WHERE d.user_id = $1::uuid) AS cards,
              (SELECT count(*) FROM quizzes WHERE user_id = $1::uuid) AS quizzes`,
      [user.id],
    );
    expect(counts).toEqual({ decks: '1', cards: '2', quizzes: '1' });

    // ── the device that was open all along gets it when the student looks at it again ──
    await returnToTab(other.page);
    const arrived = other.page.getByTestId('deck-card').filter({ hasText: deckName });
    await expect(arrived).toBeVisible();
    await expect(arrived.getByTestId('deck-card-count')).toContainText('2');
    await other.page.goto('/quizzes');
    await expect(other.page.getByTestId('quiz-card').filter({ hasText: quizTitle })).toBeVisible();

    // ── and a device that signs in later starts with everything ──
    const third = await newDevice(user, { route: '/quizzes' });
    await expect(third.page.getByTestId('quiz-card').filter({ hasText: quizTitle })).toBeVisible();
    await third.page.goto('/flashcards');
    await expect(third.page.getByTestId('deck-card').filter({ hasText: deckName })).toBeVisible();
  });

  test('/flashcards and /quizzes show what the account already has', async ({ page, user, api, signInAs }) => {
    const deck = await api(user).seedDeck({ name: 'Seeded: French verbs', cards: [
      { question: 'être', answer: 'to be' },
      { question: 'avoir', answer: 'to have' },
      { question: 'aller', answer: 'to go' },
    ] });
    const quiz = await api(user).seedQuiz({ title: 'Seeded: arithmetic' });

    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    const deckCard = page.locator(`[data-testid="deck-card"][data-deck-id="${deck.id}"]`);
    await expect(deckCard).toBeVisible();
    await expect(deckCard.getByTestId('deck-name')).toHaveText('Seeded: French verbs');
    await expect(deckCard.getByTestId('deck-card-count')).toContainText('3');
    await expect(deckCard.getByTestId('card-start')).toBeVisible();
    await expect(deckCard.getByTestId('card-edit')).toBeVisible();
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

    await page.goto('/quizzes');
    await expect(page.getByTestId('quizzes-page')).toBeVisible();
    const quizCard = page.locator(`[data-testid="quiz-card"][data-quiz-id="${quiz.id}"]`);
    await expect(quizCard).toBeVisible();
    await expect(quizCard.getByTestId('card-title')).toHaveText('Seeded: arithmetic');
    await expect(quizCard.getByTestId('card-question-count')).toHaveText('2');
    await expect(quizCard.getByTestId('card-start')).toBeVisible();
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
  });
});
