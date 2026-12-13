/**
 * Signing out, and the next student on the same browser.
 *
 * What is proven here, in a real browser against the real server:
 *  - signing out never loses work that has not been sent yet — it is kept on
 *    the device for that student and sent when they sign in again, by
 *    password or through Google / Apple;
 *  - nothing of one student is shown to, or sent by, the next student who
 *    signs in on that browser;
 *  - signing out really ends the session on the server.
 */
import crypto from 'node:crypto';
import type { BrowserContext, Page, Route } from '@playwright/test';
import {
  test,
  expect,
  goOffline,
  goOnline,
  readLocalStore,
  waitForDraft,
  waitForServiceWorker,
  waitForSynced,
  STORAGE_KEYS,
  type ApiClient,
  type Db,
  type StackInfo,
  type TestUser,
} from './support/fixtures';
import { editRow, expectCleanHeader, expectUnsent, syncNow, typeInCard, unsentOps } from './sync.helpers';

const PAYWALL_HEADING = 'Web access is for subscribers';
const SESSION_EXPIRED = 'Your session has expired. Please sign in again.';

const deckCard = (page: Page, deckId: string) => page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
const quizCard = (page: Page, quizId: string) => page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);
const sidebarLink = (page: Page, name: string) => page.locator('aside').getByRole('link', { name });

// ───────────────────────────── signing in and out, as a student does ─────────────────────────────

/** Signs out through the app's own menu and its "are you sure" dialog. */
async function signOut(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
  await page.getByRole('button', { name: 'Logout' }).last().click();
  await expect(page).toHaveURL(/\/auth\/login$/);
  await expect(page.getByTestId('login-form')).toBeVisible();
}

/** Signs in through the sign-in form that is on screen. */
async function signInWithPassword(page: Page, user: TestUser): Promise<void> {
  await page.getByTestId('login-email').fill(user.email);
  await page.getByTestId('login-password').fill(user.password);
  await page.getByTestId('login-submit').click();
}

interface Exchange {
  token: string;
  user: { id: string; email: string };
  isNewUser: boolean;
  notice?: string | null;
}

/**
 * "Continue with Google / Apple" on the sign-in page that is on screen, answered
 * on the server's stand-in page as `email`. Returns what the server gave the
 * web app in exchange for the one-time code.
 */
async function signInWithProvider(page: Page, stack: StackInfo, provider: 'google' | 'apple', email: string, name?: string): Promise<Exchange> {
  await page.getByTestId(`oauth-${provider}`).click();
  await expect(page.getByTestId('oauth-standin-page')).toBeVisible();
  expect(page.url().startsWith(`${stack.apiUrl}/api/oauth/web/`), 'the stand-in is the API server, not a real provider').toBe(true);
  await page.getByTestId('oauth-standin-email').fill(email);
  if (name) await page.getByTestId('oauth-standin-name').fill(name);
  const exchanged = page.waitForResponse((response) => response.url() === `${stack.apiBase}/oauth/web/exchange` && response.request().method() === 'POST');
  await page.getByTestId('oauth-standin-submit').click();
  const response = await exchanged;
  expect(response.status(), 'POST /oauth/web/exchange').toBe(200);
  return (await response.json()) as Exchange;
}

interface StoredSession {
  token: string | null;
  userId: string | null;
}

/** Who the web app believes is signed in on this browser. */
async function storedSession(page: Page): Promise<StoredSession> {
  return page.evaluate((keys) => {
    const raw = localStorage.getItem(keys.user);
    return { token: localStorage.getItem(keys.token), userId: raw ? ((JSON.parse(raw) as { id?: string }).id ?? null) : null };
  }, STORAGE_KEYS);
}

/** Everything in the tab's localStorage and sessionStorage, as one searchable text. */
async function everythingStored(page: Page): Promise<string> {
  return page.evaluate(() => {
    const dump = (storage: Storage) => Object.fromEntries(Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '').map((key) => [key, storage.getItem(key)]));
    return JSON.stringify({ local: dump(localStorage), session: dump(sessionStorage) });
  });
}

// ───────────────────────────── what the device and the server hold ─────────────────────────────

/** Ids of the changes waiting on this browser for `userId` (default: whoever is signed in). */
async function unsentIds(page: Page, userId?: string): Promise<string[]> {
  return (await unsentOps(page, userId)).map((op) => String(op.opId)).sort();
}

/** Which of these changes the server has accepted, and for whom. */
async function delivered(db: Db, opIds: string[]): Promise<Array<{ account: string; op: string }>> {
  return db.query<{ account: string; op: string }>('SELECT user_id::text AS account, op_id::text AS op FROM sync_ops WHERE op_id = ANY($1::uuid[]) ORDER BY op_id::text', [opIds]);
}

async function serverAnswer(db: Db, cardId: string): Promise<string | null> {
  return (await db.one<{ answer: string }>('SELECT answer FROM flashcards WHERE id = $1::uuid', [cardId]))?.answer ?? null;
}

async function serverDeckNames(db: Db, userId: string): Promise<string[]> {
  return (await db.query<{ name: string }>('SELECT name FROM flashcard_decks WHERE user_id = $1::uuid ORDER BY name', [userId])).map((row) => row.name);
}

async function serverSessions(db: Db, userId: string): Promise<number> {
  return (await db.query('SELECT 1 FROM session WHERE "userId" = $1', [userId])).length;
}

/** A separate session of the same account, as another device would have. */
async function anotherSession(api: (user: TestUser) => ApiClient, user: TestUser): Promise<string> {
  const response = await api(user).post<{ token?: string }>('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null });
  expect(response.status, 'signing in on another device').toBe(200);
  return response.data.token!;
}

/** Whether the server still accepts a session token. */
async function sessionStatus(api: (user: TestUser) => ApiClient, user: TestUser, token: string): Promise<number> {
  return (await api(user).get('/sync/pull?cursor=0', { token })).status;
}

// ───────────────────────────── working in the app ─────────────────────────────

async function createDeck(page: Page, name: string, cards: Array<{ question: string; answer: string }>): Promise<void> {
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

/** Answers every question of the quiz that is open with the given options. */
async function takeQuiz(page: Page, options: number[]): Promise<void> {
  await expect(page.getByTestId('quiz-take-page')).toBeVisible();
  for (const [index, option] of options.entries()) {
    await expect(page.getByTestId('quiz-question')).toHaveAttribute('data-index', String(index));
    const choice = page.getByTestId('quiz-option').nth(option);
    await choice.click();
    await page.getByTestId('quiz-submit').click();
    await page.getByTestId(index === options.length - 1 ? 'quiz-finish' : 'quiz-next').click();
  }
}

/** Opens a deck's editor from the Flashcards page, changes one answer and goes back — all inside the app. */
async function editAnswerInApp(page: Page, deckId: string, cardId: string, answer: string): Promise<void> {
  await deckCard(page, deckId).getByTestId('card-edit').click();
  await expect(page.locator(`[data-testid="deck-edit-page"][data-deck-id="${deckId}"]`)).toBeVisible();
  await typeInCard(page, cardId, 'answer', answer);
  await page.getByTestId('edit-done').click();
  await expect(page.getByTestId('flashcards-page')).toBeVisible();
}

/**
 * Keeps the device's "send my changes" requests waiting at the door until
 * `release()`: a slow connection, exactly when the student presses Logout.
 */
async function holdPushes(context: BrowserContext, stack: StackInfo): Promise<{ held: Promise<void>; release: () => Promise<void> }> {
  const url = `${stack.apiBase}/sync/push`;
  const waiting: Route[] = [];
  let open = false;
  let seen: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const handler = async (route: Route): Promise<void> => {
    if (open) {
      await route.fallback();
      return;
    }
    waiting.push(route);
    seen();
  };
  await context.route(url, handler);
  return {
    held,
    release: async () => {
      open = true;
      await context.unroute(url, handler);
      await Promise.all(waiting.map((route) => route.continue()));
    },
  };
}

test.describe('signing out, and the next student on the same browser', () => {
  test('work done offline and still unsent at sign-out is sent when the same student signs in again on that browser', async ({
    signedInPage: page,
    user,
    api,
    db,
  }) => {
    test.setTimeout(120_000);
    const seed = api(user);
    const deck = await seed.seedDeck({
      name: 'Plant biology',
      cards: [
        { question: 'Where does photosynthesis happen?', answer: 'Chloroplast' },
        { question: 'Which gas is taken in?', answer: 'Carbon dioxide' },
      ],
    });
    const quiz = await seed.seedQuiz({
      title: 'Leaf quiz',
      questions: [
        { question: 'Which pigment makes leaves green?', options: ['Chlorophyll', 'Melanin', 'Keratin'], correctAnswer: 0 },
        { question: 'Which gas do leaves release?', options: ['Nitrogen', 'Oxygen', 'Helium'], correctAnswer: 1 },
      ],
    });
    await page.goto('/quizzes');
    await expect(quizCard(page, quiz.id)).toBeVisible();
    await page.goto('/flashcards');
    await expect(deckCard(page, deck.id)).toBeVisible();
    await waitForSynced(page);
    await waitForServiceWorker(page);

    // ── on the train: a new deck, an edited card, a quiz taken ──
    await goOffline(page.context());
    await createDeck(page, 'Made on the train', [
      { question: 'Capital of Peru?', answer: 'Lima' },
      { question: 'Capital of Chile?', answer: 'Santiago' },
    ]);
    await editAnswerInApp(page, deck.id, deck.cardIds[0], 'Chloroplast (thylakoid membranes)');
    await sidebarLink(page, 'Quizzes').click();
    await quizCard(page, quiz.id).getByTestId('card-start').click();
    await takeQuiz(page, [0, 1]);
    await expect(page.getByTestId('quiz-results')).toHaveAttribute('data-score', '100');
    await page.getByTestId('quiz-results-back').click();
    await expect(page.getByTestId('quizzes-page')).toBeVisible();
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');

    const waiting = await unsentOps(page);
    const waitingIds = waiting.map((op) => String(op.opId)).sort();
    const written = JSON.stringify(waiting);
    expect(written).toContain('Made on the train');
    expect(written).toContain('Chloroplast (thylakoid membranes)');
    expect(waiting.some((op) => op.kind === 'quiz_attempt' &&JSON.stringify(op).includes(quiz.id)), 'the quiz attempt is waiting to be sent').toBe(true);

    // ── signs out, still offline ──
    await signOut(page);
    expect(await storedSession(page)).toEqual({ token: null, userId: null });
    // Every unsent change is still on the device, for this student.
    expect(await unsentIds(page, user.id)).toEqual(waitingIds);
    // … and none of it has reached the server.
    expect(await serverDeckNames(db, user.id)).toEqual(['Plant biology']);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('Chloroplast');
    expect(await db.query('SELECT 1 FROM quiz_attempts WHERE user_id = $1::uuid', [user.id])).toEqual([]);

    // ── the connection returns while nobody is signed in ──
    await goOnline(page.context());
    // The sign-out that could not be told to the server offline is delivered now.
    await expect.poll(() => sessionStatus(api, user, user.token), { message: 'the old session is ended on the server' }).toBe(401);
    // Nobody is signed in, so nothing is sent on anybody's behalf.
    expect(await delivered(db, waitingIds)).toEqual([]);
    expect(await unsentIds(page, user.id)).toEqual(waitingIds);

    // ── the same student signs in again ──
    await signInWithPassword(page, user);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await waitForSynced(page);
    await expectUnsent(page, 0);
    expect((await storedSession(page)).userId).toBe(user.id);

    // Everything arrived, once.
    expect((await delivered(db, waitingIds)).map((row) => row.op)).toEqual(waitingIds);
    expect((await delivered(db, waitingIds)).every((row) => row.account === user.id)).toBe(true);
    expect(await serverDeckNames(db, user.id)).toEqual(['Made on the train', 'Plant biology']);
    expect(
      await db.query('SELECT c.question, c.answer FROM flashcards c JOIN flashcard_decks d ON d.id = c.deck_id WHERE d.user_id = $1::uuid AND d.name = $2 ORDER BY c.position', [
        user.id,
        'Made on the train',
      ]),
    ).toEqual([
      { question: 'Capital of Peru?', answer: 'Lima' },
      { question: 'Capital of Chile?', answer: 'Santiago' },
    ]);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('Chloroplast (thylakoid membranes)');
    expect(await db.query('SELECT quiz_id::text AS quiz, score::int AS score FROM quiz_attempts WHERE user_id = $1::uuid', [user.id])).toEqual([{ quiz: quiz.id, score: 100 }]);

    // And the student sees it all, with nothing left to do.
    await sidebarLink(page, 'Flashcards').click();
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await expect(page.getByTestId('deck-card').filter({ hasText: 'Made on the train' }).getByTestId('deck-card-count')).toHaveText('2 cards');
    await deckCard(page, deck.id).getByTestId('card-edit').click();
    await expect(editRow(page, deck.cardIds[0]).getByTestId('card-answer-input')).toHaveValue('Chloroplast (thylakoid membranes)');
    await expectCleanHeader(page);
  });

  test("the next student on that browser sees and sends nothing of the first student's; the first student's unsent work waits for them", async ({
    signedInPage: page,
    user: a,
    createUser,
    api,
    db,
    stack,
  }) => {
    test.setTimeout(150_000);
    const b = await createUser({ name: 'Bao Nextstudent' });
    const aDeck = await api(a).seedDeck({
      name: 'Mitochondria notes',
      cards: [
        { question: 'Powerhouse of the cell?', answer: 'Mitochondrion' },
        { question: 'Its own DNA?', answer: 'Yes' },
      ],
    });
    const aQuiz = await api(a).seedQuiz({ title: 'Organelles quiz' });
    const bDeck = await api(b).seedDeck({ name: 'Volcano facts', cards: [{ question: 'Molten rock below ground?', answer: 'Magma' }] });

    await page.goto('/flashcards');
    await expect(deckCard(page, aDeck.id)).toBeVisible();
    await waitForSynced(page);
    await waitForServiceWorker(page);

    // ── the first student, offline: a filter, an edit that cannot be sent, a half-written deck ──
    await goOffline(page.context());
    await page.getByTestId('deck-search').fill('mito');
    await waitForDraft<{ search?: string }>(page, 'filters:flashcards', (filters) => filters.search === 'mito');
    await editAnswerInApp(page, aDeck.id, aDeck.cardIds[0], 'Mitochondrion (makes ATP)');
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-manual').click();
    await page.getByTestId('deck-name-input').fill('Half-written: enzymes');
    await page.getByTestId('create-row').first().getByTestId('card-question-input').fill('What lowers activation energy?');
    await waitForDraft<{ name?: string }>(page, 'deck-create', (draft) => draft.name === 'Half-written: enzymes');
    const aWaiting = await unsentIds(page);
    expect(aWaiting).toHaveLength(1);

    await signOut(page);
    await goOnline(page.context());
    await expect.poll(() => sessionStatus(api, a, a.token), { message: "the first student's session is ended on the server" }).toBe(401);

    // ── the next student signs in on the same browser ──
    const pushes: Array<{ authorization: string | null; opIds: string[] }> = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST' || request.url() !== `${stack.apiBase}/sync/push`) return;
      const body = request.postDataJSON() as { ops: Array<{ opId: string }> };
      pushes.push({ authorization: request.headers().authorization ?? null, opIds: body.ops.map((op) => op.opId) });
    });

    await signInWithPassword(page, b);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await expect(page.getByTestId('dashboard-greeting')).toContainText('Bao Nextstudent');
    await waitForSynced(page);
    const bSession = await storedSession(page);
    expect(bSession.userId).toBe(b.id);

    // Nothing the browser keeps for the signed-in student mentions the first one.
    const stored = await everythingStored(page);
    for (const trace of [a.id, a.email, a.name, a.token]) expect(stored).not.toContain(trace);

    // Flashcards: only their own deck, and no filter typed by somebody else.
    await sidebarLink(page, 'Flashcards').click();
    await expect(page.getByTestId('deck-search')).toHaveValue('');
    await expect(page.getByTestId('deck-card')).toHaveCount(1);
    await expect(deckCard(page, bDeck.id)).toBeVisible();
    await expect(page.getByText('Mitochondria notes')).toHaveCount(0);
    await expect(page.getByTestId('deck-pending')).toHaveCount(0);
    await expectCleanHeader(page);

    // The half-written deck is not offered to them.
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-manual').click();
    await expect(page.getByTestId('deck-create-page')).toBeVisible();
    await expect(page.getByTestId('deck-name-input')).toHaveValue('');
    await expect(page.getByTestId('create-row').first().getByTestId('card-question-input')).toHaveValue('');

    // Quizzes: none of the first student's.
    await sidebarLink(page, 'Quizzes').click();
    await expect(page.getByTestId('quizzes-empty')).toBeVisible();
    await expect(page.getByText('Organelles quiz')).toHaveCount(0);

    // Even with the exact address of the first student's deck or quiz there is nothing to see.
    await page.goto(`/flashcards/${aDeck.id}/edit`);
    await expect(page.getByTestId('edit-missing')).toBeVisible();
    await expect(page.getByText(/Mitochondri/)).toHaveCount(0);
    await page.goto(`/quiz/${aQuiz.id}/take`);
    await expect(page.getByTestId('quiz-not-found')).toBeVisible();

    // Their own work syncs as usual …
    await page.goto('/flashcards');
    await editAnswerInApp(page, bDeck.id, bDeck.cardIds[0], 'Magma (lava once it erupts)');
    await waitForSynced(page);
    expect(await serverAnswer(db, bDeck.cardIds[0])).toBe('Magma (lava once it erupts)');

    // … and what this session sent was theirs alone: never one of the first student's changes.
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((push) => push.authorization === `Bearer ${bSession.token}`)).toBe(true);
    expect(pushes.flatMap((push) => push.opIds).filter((opId) => aWaiting.includes(opId))).toEqual([]);
    expect(await delivered(db, aWaiting)).toEqual([]);
    expect(await serverAnswer(db, aDeck.cardIds[0])).toBe('Mitochondrion');
    expect(await serverDeckNames(db, a.id)).toEqual(['Mitochondria notes']);
    expect(await serverDeckNames(db, b.id)).toEqual(['Volcano facts']);

    // The second student's own on-device data holds nothing of the first's …
    const bEntities = (await readLocalStore<{ id?: string; key?: string }>(page, 'entities')) ?? [];
    expect(JSON.stringify(bEntities)).not.toContain(aDeck.id);
    expect(JSON.stringify(bEntities)).not.toContain(aQuiz.id);
    expect(await unsentIds(page)).toEqual([]);
    // … while the first student's unsent change and drafts are still on the device, under their own account.
    expect(await unsentIds(page, a.id)).toEqual(aWaiting);
    const aDrafts = (await readLocalStore<{ key: string }>(page, 'drafts', a.id)) ?? [];
    expect(aDrafts.map((draft) => draft.key)).toEqual(expect.arrayContaining(['deck-create', 'filters:flashcards']));

    // ── the second student leaves; the first comes back ──
    await signOut(page);
    await signInWithPassword(page, a);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await waitForSynced(page);
    expect((await storedSession(page)).userId).toBe(a.id);

    // The change that waited is delivered, to the right account, once.
    expect(await delivered(db, aWaiting)).toEqual([{ account: a.id, op: aWaiting[0] }]);
    expect(await serverAnswer(db, aDeck.cardIds[0])).toBe('Mitochondrion (makes ATP)');
    expect(await serverAnswer(db, bDeck.cardIds[0])).toBe('Magma (lava once it erupts)');
    expect(await serverDeckNames(db, a.id)).toEqual(['Mitochondria notes']);

    // Their filter and their half-written deck are as they left them; nothing of the other student is here.
    await sidebarLink(page, 'Flashcards').click();
    await expect(page.getByTestId('deck-search')).toHaveValue('mito');
    await expect(page.getByTestId('deck-card')).toHaveCount(1);
    await expect(deckCard(page, aDeck.id)).toBeVisible();
    await page.getByTestId('deck-search').fill('');
    await expect(page.getByTestId('deck-card')).toHaveCount(1);
    await expect(page.getByText('Volcano facts')).toHaveCount(0);
    await page.getByTestId('deck-create').click();
    await page.getByTestId('create-manual').click();
    await expect(page.getByTestId('deck-name-input')).toHaveValue('Half-written: enzymes');
    await expect(page.getByTestId('create-row').first().getByTestId('card-question-input')).toHaveValue('What lowers activation energy?');
    const after = await everythingStored(page);
    for (const trace of [b.id, b.email, b.name]) expect(after).not.toContain(trace);
  });

  test('the Home page is the signed-in student\'s own, seconds after another student signed out of this browser', async ({
    signedInPage: page,
    user: a,
    createUser,
    stack,
  }) => {
    const b = await createUser({ name: 'Bao Nextstudent' });
    // The first student's Home page has just been loaded from the server; the browser may keep what the server answered.
    const greeting = page.getByTestId('dashboard-greeting');
    await expect(greeting).toContainText(a.name);
    // (a first load that fails is tried again by the page itself, every 30 seconds)
    await expect(greeting).toContainText('Updated', { timeout: 45_000 });
    await expect(page.getByTestId('dashboard-refresh')).toBeEnabled();
    await signOut(page);

    // The first answer to a request that is not the first student's.
    const answered = page.waitForResponse(
      (response) => response.url() === `${stack.apiBase}/stats/dashboard` && response.request().headers().authorization !== `Bearer ${a.token}`,
    );
    await signInWithPassword(page, b);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();

    // What the app is handed for the second student's request is the second student's …
    const body = (await (await answered).json()) as { user: { id: string; name: string; email: string } };
    expect(body.user).toMatchObject({ id: b.id, name: 'Bao Nextstudent', email: b.email });
    // … and so is what is on screen.
    await expect(greeting).toContainText('Bao Nextstudent');
    await waitForSynced(page);
    await expect(greeting).toContainText('Bao Nextstudent');
    await expect(page.getByText(a.name)).toHaveCount(0);
    await expect(page.getByText(a.email)).toHaveCount(0);
  });

  test('signing out online sends what is pending first, ends the session on the server and leaves nothing of the student on the browser', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
  }) => {
    test.setTimeout(120_000);
    const deck = await api(user).seedDeck({
      name: 'Chemistry basics',
      cards: [
        { question: 'Formula of water?', answer: 'H2O' },
        { question: 'Symbol for sodium?', answer: 'Na' },
      ],
    });
    // Moving around inside the app, so that "Back" after signing out stays in this page.
    await syncNow(page);
    await sidebarLink(page, 'Flashcards').click();
    await expect(deckCard(page, deck.id)).toBeVisible();
    await deckCard(page, deck.id).getByTestId('card-edit').click();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();

    // ── an edit whose request is still on its way when Logout is pressed ──
    const slowConnection = await holdPushes(page.context(), stack);
    await typeInCard(page, deck.cardIds[0], 'answer', 'H2O (two hydrogen, one oxygen)');
    await slowConnection.held;
    await expectUnsent(page, 1);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('H2O');

    const order: string[] = [];
    page.on('response', (response) => {
      if (response.url() === `${stack.apiBase}/sync/push`) order.push(`changes sent (${response.status()})`);
    });
    page.on('request', (request) => {
      if (request.url() === `${stack.apiBase}/auth/sign-out`) order.push('sign-out');
    });

    await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
    await page.getByRole('button', { name: 'Logout' }).last().click();
    await slowConnection.release();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();

    // The edit was sent before the session was given up.
    expect(order[0]).toBe('changes sent (200)');
    expect(order.at(-1)).toBe('sign-out');
    expect(order.filter((event) => event === 'sign-out')).toHaveLength(1);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('H2O (two hydrogen, one oxygen)');

    // The session is over on the server, not just forgotten by the browser.
    await expect.poll(() => serverSessions(db, user.id), { message: 'the session row is gone' }).toBe(0);
    expect((await api(user).get('/auth/get-session')).data).toBeNull();
    expect(await sessionStatus(api, user, user.token)).toBe(401);
    expect((await api(user).post('/sync/push', { deviceId: 'old-session', ops: [] })).status).toBe(401);

    // Nothing of the student is left in the browser's storage …
    expect(await storedSession(page)).toEqual({ token: null, userId: null });
    const stored = await everythingStored(page);
    for (const trace of [user.id, user.email, user.name, user.token]) expect(stored).not.toContain(trace);
    expect(stored).not.toContain('Chemistry basics');
    // … and nothing in the on-device database: no cached decks, nothing waiting.
    expect((await readLocalStore(page, 'entities', user.id)) ?? []).toEqual([]);
    expect((await readLocalStore(page, 'outbox', user.id)) ?? []).toEqual([]);
    expect((await readLocalStore(page, 'conflicts', user.id)) ?? []).toEqual([]);

    // "Back" does not bring the deck back.
    await page.goBack();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect(page.getByTestId('deck-card')).toHaveCount(0);
    await expect(page.getByTestId('edit-row')).toHaveCount(0);
    await expect(page.getByText('Chemistry basics')).toHaveCount(0);

    // Neither does the address of a protected page, typed in.
    for (const route of [`/flashcards/${deck.id}/edit`, `/flashcards/${deck.id}/study`, '/flashcards', '/dashboard']) {
      await page.goto(route);
      await expect(page).toHaveURL(/\/auth\/login$/);
      await expect(page.getByTestId('login-form')).toBeVisible();
      await expect(page.getByText(/Chemistry basics|H2O/)).toHaveCount(0);
    }
  });

  test('two tabs of one student: signing out in one empties the other and leads it to sign-in, without errors', async ({ signedInPage: first, user, api, db }) => {
    const deck = await api(user).seedDeck({ name: 'Open in two tabs', cards: [{ question: 'Speed of light?', answer: '299,792 km/s' }] });
    await first.goto('/flashcards');
    await expect(deckCard(first, deck.id)).toBeVisible();
    const second = await first.context().newPage();
    await second.goto('/flashcards');
    await deckCard(second, deck.id).getByTestId('card-edit').click();
    await expect(editRow(second, deck.cardIds[0]).getByTestId('card-answer-input')).toHaveValue('299,792 km/s');
    await waitForSynced(first);
    await waitForSynced(second);

    await signOut(first);

    // The other tab stops showing the student's cards by itself …
    await expect(second.getByTestId('edit-row')).toHaveCount(0);
    await expect(second.getByText('Open in two tabs')).toHaveCount(0);
    await expect(second).toHaveURL(/\/auth\/login$/);
    await expect(second.getByTestId('login-form')).toBeVisible();
    expect(await storedSession(second)).toEqual({ token: null, userId: null });
    // … and whatever is tried there next leads to sign-in, not to the data.
    await second.goBack();
    await expect(second).toHaveURL(/\/auth\/login$/);
    await expect(second.getByTestId('login-form')).toBeVisible();
    await expect(second.getByTestId('deck-card')).toHaveCount(0);
    await second.goto(`/flashcards/${deck.id}/edit`);
    await expect(second).toHaveURL(/\/auth\/login$/);
    await expect(second.getByTestId('login-form')).toBeVisible();
    await expect(second.getByTestId('edit-row')).toHaveCount(0);
    await expect.poll(() => serverSessions(db, user.id)).toBe(0);

    // Signing in again in one tab brings the other back too.
    // (the tab that was asked for the deck lands on the deck)
    await signInWithPassword(second, user);
    await expect(second).toHaveURL(new RegExp(`/flashcards/${deck.id}/edit$`));
    await expect(editRow(second, deck.cardIds[0]).getByTestId('card-answer-input')).toHaveValue('299,792 km/s');
    await expect(first.getByTestId('dashboard-page')).toBeVisible();
    await sidebarLink(first, 'Flashcards').click();
    await expect(deckCard(first, deck.id)).toBeVisible();
    await waitForSynced(first);
    await expectCleanHeader(first);
  });

  test('a session ended by the server while changes are unsent: the app asks to sign in, keeps the changes and sends them after sign-in', async ({
    signedInPage: page,
    user,
    api,
    db,
    guard,
  }) => {
    test.setTimeout(120_000);
    // The server refusing the ended session is the point of this test.
    guard.allow('401 (Unauthorized)');
    const deck = await api(user).seedDeck({
      name: 'Geography',
      cards: [
        { question: 'Longest river in Africa?', answer: 'Nile' },
        { question: 'Largest desert?', answer: 'Antarctica' },
      ],
    });
    await page.goto(`/flashcards/${deck.id}/edit`);
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await waitForSynced(page);

    await goOffline(page.context());
    await typeInCard(page, deck.cardIds[0], 'answer', 'Nile (about 6,650 km)');
    const waiting = await unsentIds(page);
    expect(waiting).toHaveLength(1);

    // Somewhere else the session is ended (password changed, "sign out everywhere", an administrator).
    await db.query('DELETE FROM session WHERE "userId" = $1', [user.id]);
    await goOnline(page.context());

    // The app notices, says so, and asks to sign in.
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect(page.getByText(SESSION_EXPIRED).first()).toBeVisible();
    expect(await storedSession(page)).toEqual({ token: null, userId: null });
    await expect(page.getByText('Geography')).toHaveCount(0);

    // The change was refused, not lost: it is still on the device for this student.
    expect(await unsentIds(page, user.id)).toEqual(waiting);
    expect(await delivered(db, waiting)).toEqual([]);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('Nile');

    // Signing in again returns to the page they were on, and the change is sent.
    await signInWithPassword(page, user);
    await expect(page).toHaveURL(new RegExp(`/flashcards/${deck.id}/edit$`));
    await expect(editRow(page, deck.cardIds[0]).getByTestId('card-answer-input')).toHaveValue('Nile (about 6,650 km)');
    await waitForSynced(page);
    await expectUnsent(page, 0);
    expect(await delivered(db, waiting)).toEqual([{ account: user.id, op: waiting[0] }]);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('Nile (about 6,650 km)');
    await expectCleanHeader(page);
  });

  test('unsent offline work survives signing back in with Google: same account, work delivered; a never-verified password account has its password switched off, as documented', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
  }) => {
    test.setTimeout(120_000);
    // A password sign-up does not confirm the address.
    expect(await db.one('SELECT "emailVerified" AS verified FROM "user" WHERE id = $1', [user.id])).toEqual({ verified: false });
    const deck = await api(user).seedDeck({ name: 'History dates', cards: [{ question: 'Fall of the Berlin Wall?', answer: '1989' }] });
    const otherDevice = await anotherSession(api, user);
    expect(await sessionStatus(api, user, otherDevice)).toBe(200);

    await page.goto('/flashcards');
    await expect(deckCard(page, deck.id)).toBeVisible();
    await waitForSynced(page);
    await waitForServiceWorker(page);

    await goOffline(page.context());
    await editAnswerInApp(page, deck.id, deck.cardIds[0], '9 November 1989');
    await createDeck(page, 'Written with no signal', [{ question: 'First Moon landing?', answer: '1969' }]);
    const waiting = await unsentIds(page);
    expect(waiting.length).toBeGreaterThanOrEqual(2);
    await signOut(page);
    expect(await unsentIds(page, user.id)).toEqual(waiting);

    // ── back online, this time "Continue with Google", with the same address ──
    await goOnline(page.context());
    await expect(page.getByTestId('oauth-google')).toBeVisible();
    const exchange = await signInWithProvider(page, stack, 'google', user.email);

    // The same account — not a second one for the same address.
    expect(exchange.user.id).toBe(user.id);
    expect(exchange.isNewUser).toBe(false);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    expect(await storedSession(page)).toEqual({ token: exchange.token, userId: user.id });
    expect(await db.query('SELECT id FROM "user" WHERE lower(email) = lower($1)', [user.email])).toEqual([{ id: user.id }]);

    // The work that was waiting is delivered to it.
    await waitForSynced(page);
    await expectUnsent(page, 0);
    expect((await delivered(db, waiting)).map((row) => [row.account, row.op])).toEqual(waiting.map((op) => [user.id, op]));
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('9 November 1989');
    expect(await serverDeckNames(db, user.id)).toEqual(['History dates', 'Written with no signal']);
    await sidebarLink(page, 'Flashcards').click();
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await expectCleanHeader(page);

    // ── docs/DATABASE_AND_AUTH.md, "Linking Google or Apple to an existing account", never-verified address ──
    // the exchange says so, and the web app tells the person;
    expect(exchange.notice).toBe('password_reset_required');
    const notice = page.getByTestId('auth-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Because you signed in with Google, password sign-in for this account was turned off');
    await expect(notice).toContainText('Forgot password');
    // the address is marked verified;
    expect(await db.one('SELECT "emailVerified" AS verified FROM "user" WHERE id = $1', [user.id])).toEqual({ verified: true });
    // the password is removed;
    const accounts = await db.query<{ provider: string; password: string | null }>('SELECT "providerId" AS provider, password FROM account WHERE "userId" = $1 ORDER BY "providerId"', [user.id]);
    expect(accounts.map((account) => account.provider)).toContain('google');
    expect(accounts.filter((account) => account.password)).toEqual([]);
    const withOldPassword = await api(user).post('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null });
    expect(withOldPassword.ok).toBe(false);
    // every session that existed is ended — this browser's old one and the other device's;
    expect(await sessionStatus(api, user, user.token)).toBe(401);
    expect(await sessionStatus(api, user, otherDevice)).toBe(401);
    expect(await serverSessions(db, user.id)).toBe(1);
    expect(await sessionStatus(api, user, exchange.token)).toBe(200);
    // and it is on record.
    expect(await db.query('SELECT event_type FROM security_events WHERE user_id = $1', [user.id])).toEqual([{ event_type: 'oauth_link_password_removed' }]);

    // The message stays until dismissed, then it is gone for good.
    await page.reload();
    await expect(page.getByTestId('auth-notice')).toBeVisible();
    await page.getByTestId('auth-notice-dismiss').click();
    await expect(page.getByTestId('auth-notice')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await expect(page.getByTestId('auth-notice')).toHaveCount(0);
  });

  test('unsent offline work survives signing back in with Apple on a verified account: linked quietly — password, other sessions and data untouched', async ({
    signedInPage: page,
    user,
    api,
    db,
    stack,
  }) => {
    test.setTimeout(120_000);
    // This student has confirmed their address.
    await db.query('UPDATE "user" SET "emailVerified" = true WHERE id = $1', [user.id]);
    const deck = await api(user).seedDeck({ name: 'Music theory', cards: [{ question: 'Notes in an octave?', answer: '12' }] });
    const otherDevice = await anotherSession(api, user);

    await page.goto('/flashcards');
    await expect(deckCard(page, deck.id)).toBeVisible();
    await waitForSynced(page);
    await waitForServiceWorker(page);

    await goOffline(page.context());
    await editAnswerInApp(page, deck.id, deck.cardIds[0], '12 semitones');
    const waiting = await unsentIds(page);
    expect(waiting).toHaveLength(1);
    await signOut(page);

    await goOnline(page.context());
    await expect(page.getByTestId('oauth-apple')).toBeVisible();
    const exchange = await signInWithProvider(page, stack, 'apple', user.email.toUpperCase());

    expect(exchange.user.id).toBe(user.id);
    expect(exchange.isNewUser).toBe(false);
    expect(exchange.notice ?? null).toBeNull();
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    expect((await storedSession(page)).userId).toBe(user.id);
    await waitForSynced(page);
    await expectUnsent(page, 0);
    expect(await delivered(db, waiting)).toEqual([{ account: user.id, op: waiting[0] }]);
    expect(await serverAnswer(db, deck.cardIds[0])).toBe('12 semitones');
    await expect(page.getByTestId('auth-notice')).toHaveCount(0);
    await expectCleanHeader(page);

    // Linked without any of the precautions: one account, password still good, the other device still signed in, nothing on record.
    expect(await db.query('SELECT id FROM "user" WHERE lower(email) = lower($1)', [user.email])).toEqual([{ id: user.id }]);
    const accounts = await db.query<{ provider: string; has_password: boolean }>(
      'SELECT "providerId" AS provider, password IS NOT NULL AS has_password FROM account WHERE "userId" = $1 ORDER BY "providerId"',
      [user.id],
    );
    expect(accounts).toEqual([
      { provider: 'apple', has_password: false },
      { provider: 'credential', has_password: true },
    ]);
    expect(await sessionStatus(api, user, otherDevice)).toBe(200);
    const withPassword = await api(user).post('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null });
    expect(withPassword.status).toBe(200);
    expect(await db.query("SELECT 1 FROM security_events WHERE user_id = $1 AND event_type = 'oauth_link_password_removed'", [user.id])).toEqual([]);
  });

  test("a new student signing up with Google on a browser that holds another student's unsent work is asked only for their study level, lands in the app, and gets none of it", async ({
    signedInPage: page,
    user: a,
    api,
    db,
    stack,
    setTier,
    guard,
  }) => {
    test.setTimeout(120_000);
    // A new account has no subscription: until it has one the server answers its sync with 402 and the web app shows the paywall.
    guard.allow('402 (Payment Required)');
    const aDeck = await api(a).seedDeck({ name: 'Left behind deck', cards: [{ question: 'Largest planet?', answer: 'Jupiter' }] });
    await page.goto('/flashcards');
    await expect(deckCard(page, aDeck.id)).toBeVisible();
    await waitForSynced(page);
    await waitForServiceWorker(page);
    await goOffline(page.context());
    await editAnswerInApp(page, aDeck.id, aDeck.cardIds[0], 'Jupiter (a gas giant)');
    const aWaiting = await unsentIds(page);
    expect(aWaiting).toHaveLength(1);
    await signOut(page);
    await goOnline(page.context());

    // ── somebody new presses "Continue with Google" ──
    const email = `e2e-newcomer-${crypto.randomBytes(6).toString('hex')}@example.com`;
    await expect(page.getByTestId('oauth-google')).toBeVisible();
    const exchange = await signInWithProvider(page, stack, 'google', email, 'Noor Newcomer');
    expect(exchange.isNewUser).toBe(true);
    expect(exchange.user.id).not.toBe(a.id);
    const newcomer = { id: exchange.user.id } as TestUser;

    // One question, and only one: the study level.
    await expect(page).toHaveURL(/\/auth\/complete-profile/);
    const form = page.getByTestId('complete-profile-form');
    await expect(form).toBeVisible();
    await expect(form.locator('select')).toHaveCount(1);
    await expect(form.locator('input, textarea')).toHaveCount(0);
    await expect(page.locator('input[type="password"], input[type="email"], input[type="text"]')).toHaveCount(0);
    await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
    await page.getByTestId('complete-profile-level').selectOption('college');
    await page.getByTestId('complete-profile-submit').click();

    // A new account is on the free plan, and the web app is for subscribers (existing policy).
    await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();
    expect(
      await db.one(
        'SELECT u."emailVerified" AS verified, p.student_type AS level, p.subscription_tier AS tier FROM "user" u JOIN profiles p ON p.id = u.uid WHERE u.id = $1',
        [newcomer.id],
      ),
    ).toEqual({ verified: true, level: 'college', tier: 'free' });
    await expect(page.getByText(/Left behind deck|Jupiter/)).toHaveCount(0);

    // Once the subscription is there (bought in the mobile app) they are in the app, with their own empty account.
    await setTier(newcomer, 'premium');
    await expect(page.getByTestId('dashboard-page')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('dashboard-greeting')).toContainText('Noor');
    await waitForSynced(page);
    await sidebarLink(page, 'Flashcards').click();
    await expect(page.getByTestId('decks-empty')).toBeVisible();
    await expect(page.getByTestId('deck-card')).toHaveCount(0);
    await expect(page.getByText(/Left behind deck|Jupiter/)).toHaveCount(0);
    await sidebarLink(page, 'Quizzes').click();
    await expect(page.getByTestId('quizzes-empty')).toBeVisible();
    await expectCleanHeader(page);
    const stored = await everythingStored(page);
    for (const trace of [a.id, a.email, a.name, a.token]) expect(stored).not.toContain(trace);

    // Nothing of the first student was sent or taken over; their change still waits for them on this device.
    expect(await serverDeckNames(db, newcomer.id)).toEqual([]);
    expect(await delivered(db, aWaiting)).toEqual([]);
    expect(await serverAnswer(db, aDeck.cardIds[0])).toBe('Jupiter');
    expect(await unsentIds(page)).toEqual([]);
    expect(await unsentIds(page, a.id)).toEqual(aWaiting);
  });
});
