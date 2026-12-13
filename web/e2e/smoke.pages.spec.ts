import type { Locator, Page } from '@playwright/test';
import { test, expect, waitForSynced } from './support/fixtures';

interface PrimaryPage {
  route: string;
  /** Something only that page shows once it has rendered. */
  marker: (page: Page) => Locator;
}

const PRIMARY_PAGES: PrimaryPage[] = [
  { route: '/dashboard', marker: (page) => page.getByTestId('dashboard-page') },
  { route: '/flashcards', marker: (page) => page.getByTestId('flashcards-page') },
  { route: '/quizzes', marker: (page) => page.getByTestId('quizzes-page') },
  { route: '/files', marker: (page) => page.getByTestId('files-page') },
  { route: '/chat', marker: (page) => page.getByTestId('tutor-section') },
  { route: '/settings', marker: (page) => page.getByTestId('settings-page') },
  { route: '/profile', marker: (page) => page.getByRole('heading', { name: 'Profile Settings' }) },
  { route: '/help', marker: (page) => page.getByRole('heading', { name: 'Frequently Asked Questions' }) },
];

test.describe('every primary page opens cleanly for a signed-in student', () => {
  for (const { route, marker } of PRIMARY_PAGES) {
    test(`${route} opens without an error`, async ({ signedInPage: page, stack }) => {
      // Every answer the API gives while the page opens must be a success.
      const refused: string[] = [];
      page.on('response', (response) => {
        if (response.url().startsWith(stack.apiUrl) && response.status() >= 400) {
          refused.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
      });

      await page.goto(route);
      await expect(marker(page)).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${route}$`));
      // The page has asked for everything it starts with.
      await page.waitForLoadState('networkidle');
      await waitForSynced(page);

      expect(refused).toEqual([]);
      // No toast of any kind for simply opening a page, and no generic error text
      // (console errors and "An error occurred" are checked for every test by the guard).
      await expect(page.locator('#_rht_toaster [role="status"]')).toHaveCount(0);
      await expect(page.getByText('An error occurred')).toHaveCount(0);
      await expect(page.getByText('Something went wrong')).toHaveCount(0);
    });
  }

  test('a deep link opened in a new tab shows that item', async ({ signedInPage: page, context, user, api }) => {
    const deck = await api(user).seedDeck({
      name: 'Deep link deck',
      cards: [
        { question: 'First question', answer: 'First answer' },
        { question: 'Second question', answer: 'Second answer' },
      ],
    });
    const quiz = await api(user).seedQuiz({ title: 'Deep link quiz' });
    await expect(page.getByTestId('dashboard-page')).toBeVisible();

    // The deck was made elsewhere after this browser last synced: the new tab has to fetch it.
    const deckTab = await context.newPage();
    await deckTab.goto(`/flashcards/${deck.id}/edit`);
    await expect(deckTab.getByTestId('deck-edit-page')).toBeVisible();
    await expect(deckTab.getByTestId('edit-row')).toHaveCount(2);
    await expect(deckTab.getByTestId('deck-name-input')).toHaveValue('Deep link deck');
    await expect(deckTab.getByTestId('card-question-input').first()).toHaveValue('First question');
    await expect(deckTab).toHaveURL(new RegExp(`/flashcards/${deck.id}/edit$`));

    const quizTab = await context.newPage();
    await quizTab.goto(`/quiz/${quiz.id}/take`);
    await expect(quizTab.getByTestId('quiz-take-page')).toBeVisible();
    await expect(quizTab.getByTestId('quiz-question')).toBeVisible();
    await expect(quizTab).toHaveURL(new RegExp(`/quiz/${quiz.id}/take$`));

    // The first tab is still where it was, signed in.
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
  });

  test('an address that does not exist shows the not-found page, not a blank screen', async ({ signedInPage: page }) => {
    await page.goto('/no-such-page');
    await expect(page.getByRole('heading', { name: /not found|404/i }).first()).toBeVisible();
  });
});
