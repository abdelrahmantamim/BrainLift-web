import crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, getStack, waitForSynced, STORAGE_KEYS, type Db } from './support/fixtures';

type Provider = 'google' | 'apple';
const PROVIDER_NAME: Record<Provider, string> = { google: 'Google', apple: 'Apple' };

const PAYWALL_HEADING = 'Web access is for subscribers';
const STANDIN_NOTE = 'Local test sign-in: these buttons use a stand-in, not real Google or Apple.';

// Every test here makes several full-page round trips through the provider stand-in; the machine is shared with other suites.
test.describe.configure({ timeout: 240_000 });

/** A fresh address nobody has an account for. */
const newAddress = (label: string): string => `e2e-${label}-${crypto.randomBytes(6).toString('hex')}@example.com`;

/** Presses "Continue with …" on the Sign-in or Sign-up page and waits for the stand-in's page. */
async function openStandIn(page: Page, provider: Provider): Promise<void> {
  const stack = getStack();
  await page.getByTestId(`oauth-${provider}`).click();
  await expect(page.getByTestId('oauth-standin-page')).toBeVisible();
  // The stand-in is the API server itself, not Google or Apple.
  expect(page.url().startsWith(`${stack.apiUrl}/api/oauth/web/`)).toBe(true);
  await expect(page.locator('input[name="provider"]')).toHaveValue(provider);
}

/** Answers the stand-in's page as the given person; the browser then travels back to the web app. */
async function answerStandIn(page: Page, email: string, options: { name?: string; verified?: boolean } = {}): Promise<void> {
  await page.getByTestId('oauth-standin-email').fill(email);
  if (options.name) await page.getByTestId('oauth-standin-name').fill(options.name);
  if (options.verified === false) await page.getByTestId('oauth-standin-verified').uncheck();
  await page.getByTestId('oauth-standin-submit').click();
}

/** The whole provider round trip, started from the Sign-in or Sign-up page that is open. */
async function signInWith(page: Page, provider: Provider, email: string, options: { name?: string; verified?: boolean } = {}): Promise<void> {
  const stack = getStack();
  await openStandIn(page, provider);
  await answerStandIn(page, email, options);
  await page.waitForURL((url) => url.href.startsWith(stack.webUrl));
}

interface StoredSession {
  token: string | null;
  userId: string | null;
  email: string | null;
}

/** What the web app has stored about who is signed in on this device. */
async function storedSession(page: Page): Promise<StoredSession> {
  return page.evaluate((keys) => {
    const raw = localStorage.getItem(keys.user);
    const user = raw ? (JSON.parse(raw) as { id?: string; email?: string }) : null;
    return { token: localStorage.getItem(keys.token), userId: user?.id ?? null, email: user?.email ?? null };
  }, STORAGE_KEYS);
}

interface AccountRows {
  users: Array<{ id: string; email: string; verified: boolean; role: string | null }>;
  providers: string[];
  hasPassword: boolean;
  studentType: string | null;
  tier: string | null;
  sessions: number;
}

/** Everything the server holds about the accounts using an address (any letter case). */
async function accountRows(db: Db, email: string): Promise<AccountRows> {
  const users = await db.query<{ id: string; email: string; verified: boolean; role: string | null }>(
    'SELECT id, email, "emailVerified" AS verified, role FROM "user" WHERE lower(email) = lower($1) ORDER BY "createdAt"',
    [email],
  );
  if (users.length === 0) return { users, providers: [], hasPassword: false, studentType: null, tier: null, sessions: 0 };
  const id = users[0].id;
  const accounts = await db.query<{ provider: string; password: string | null }>('SELECT "providerId" AS provider, password FROM account WHERE "userId" = $1 ORDER BY "providerId"', [id]);
  const profile = await db.query<{ student_type: string | null; subscription_tier: string | null }>('SELECT student_type, subscription_tier FROM profiles WHERE id = $1::uuid', [id]);
  const sessions = await db.query('SELECT 1 FROM session WHERE "userId" = $1', [id]);
  return {
    users,
    providers: accounts.map((account) => account.provider),
    hasPassword: accounts.some((account) => account.provider === 'credential' && !!account.password),
    studentType: profile[0]?.student_type ?? null,
    tier: profile[0]?.subscription_tier ?? null,
    sessions: sessions.length,
  };
}

/** The study-level question, and nothing else, is being asked. */
async function expectOnlyStudyLevelAsked(page: Page, email: string): Promise<void> {
  await expect(page).toHaveURL(/\/auth\/complete-profile/);
  await expect(page.getByRole('heading', { level: 1, name: 'One quick question' })).toBeVisible();
  const form = page.getByTestId('complete-profile-form');
  await expect(form).toBeVisible();
  // One question: the level. No name, no e-mail, no password, nothing else to fill in.
  await expect(form.locator('input, textarea')).toHaveCount(0);
  await expect(form.locator('select')).toHaveCount(1);
  await expect(page.locator('input[type="password"], input[type="email"], input[type="text"]')).toHaveCount(0);
  const level = page.getByTestId('complete-profile-level');
  await expect(level).toHaveValue('');
  expect(await level.locator('option:not([disabled])').allTextContents()).toEqual(
    expect.arrayContaining(['Elementary', 'Middle School', 'High School', 'College', 'Adult Learner']),
  );
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  await expect(page.getByText('An error occurred')).toHaveCount(0);
}

/** Signs out through the app's own menu. */
async function signOut(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
  await page.getByRole('button', { name: 'Logout' }).last().click();
  await expect(page).toHaveURL(/\/auth\/login/);
  await expect(page.getByTestId('login-form')).toBeVisible();
}

test.describe('Google and Apple sign-in: the buttons', () => {
  test('Sign-in and Sign-up both offer Google and Apple, labelled as a local stand-in, and the stand-in says it is not the real thing', async ({ page, stack }) => {
    for (const { route, form } of [
      { route: '/auth/login', form: 'login-form' },
      { route: '/auth/register', form: 'register-form' },
    ]) {
      await page.goto(route);
      await expect(page.getByTestId(form), route).toBeVisible();
      const buttons = page.getByTestId('oauth-buttons');
      await expect(buttons, route).toBeVisible();
      await expect(buttons.getByTestId('oauth-google'), route).toBeVisible();
      await expect(buttons.getByTestId('oauth-google'), route).toHaveText('Continue with Google');
      await expect(buttons.getByTestId('oauth-google'), route).toBeEnabled();
      await expect(buttons.getByTestId('oauth-apple'), route).toBeVisible();
      await expect(buttons.getByTestId('oauth-apple'), route).toHaveText('Continue with Apple');
      await expect(buttons.getByTestId('oauth-apple'), route).toBeEnabled();
      await expect(buttons.getByRole('button'), route).toHaveCount(2);
      // Said on the page itself, before anything is pressed.
      await expect(buttons.getByTestId('oauth-standin-note'), route).toHaveText(STANDIN_NOTE);
      await expect(page.getByText('An error occurred'), route).toHaveCount(0);

      for (const provider of ['google', 'apple'] as const) {
        await page.goto(route);
        await openStandIn(page, provider);
        const name = PROVIDER_NAME[provider];
        await expect(page).toHaveTitle(`Local stand-in for ${name} sign-in`);
        await expect(page.getByText('LOCAL STAND-IN', { exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(`This is not ${name}.`);
        await expect(page.locator('p.note')).toContainText('test page served by your own BrainLift server');
        await expect(page.locator('p.note')).toContainText('switched off in production');
        await expect(page.getByTestId('oauth-standin-submit')).toHaveText('Continue as this test user');
        // It never left this machine.
        expect(new URL(page.url()).origin).toBe(stack.apiUrl);
      }
    }
  });
});

test.describe('Google and Apple sign-in: a new student', () => {
  for (const provider of ['google', 'apple'] as const) {
    const name = PROVIDER_NAME[provider];
    // Google from the Sign-in page, Apple from the Sign-up page: both pages start the same thing.
    const startRoute = provider === 'google' ? '/auth/login' : '/auth/register';

    test(`a new student who continues with ${name} is asked only for the study level, then is in the app`, async ({ page, db, stack, guard }) => {
      // A new account is on the free plan: the web app shows its paywall and the server answers 402.
      guard.allow('402 (Payment Required)');
      const email = newAddress(`new-${provider}`);
      expect((await accountRows(db, email)).users).toEqual([]);

      await page.goto(startRoute);
      await signInWith(page, provider, email, { name: 'Nora Newcomer' });

      // Not the app yet, and not a form asking who they are: one question.
      await expectOnlyStudyLevelAsked(page, email);
      // The one-time code is gone from the address bar.
      expect(page.url()).not.toContain('code=');
      expect(page.url()).not.toContain('#');

      // The account exists already, verified by the provider, without a password and without a level.
      const before = await accountRows(db, email);
      expect(before.users).toHaveLength(1);
      expect(before.users[0]).toMatchObject({ email, verified: true });
      expect(before.users[0].role).not.toBe('admin');
      expect(before.providers).toEqual([provider]);
      expect(before.hasPassword).toBe(false);
      expect(before.studentType).toBeNull();
      expect(before.tier).toBe('free');
      expect(before.sessions).toBe(1);
      const session = await storedSession(page);
      expect(session.userId).toBe(before.users[0].id);
      expect(session.email).toBe(email);
      expect(session.token).toBeTruthy();

      // The rest of the app waits for the answer, wherever they try to go.
      await page.goto('/flashcards');
      await expect(page).toHaveURL(/\/auth\/complete-profile/);
      await expect(page.getByTestId('flashcards-page')).toHaveCount(0);
      await expect(page.getByTestId('complete-profile-form')).toBeVisible();

      // "Continue" without an answer explains itself.
      await page.getByTestId('complete-profile-submit').click();
      await expect(page.getByRole('alert')).toHaveText('Choose your study level to continue.');
      expect((await accountRows(db, email)).studentType).toBeNull();

      await page.getByTestId('complete-profile-level').selectOption({ label: 'College' });
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.getByTestId('complete-profile-submit').click();

      // In the app, at the page they asked for. A new account is on the free plan,
      // and for the free plan the web app is the subscription screen (existing policy).
      await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();
      await expect(page).toHaveURL(/\/flashcards$/);
      await expect.poll(async () => (await accountRows(db, email)).studentType).toBe('college');

      // The same person, once subscribed, gets the app itself — without being asked anything again.
      await db.query("UPDATE profiles SET subscription_tier = 'premium' WHERE id = $1::uuid", [before.users[0].id]);
      await page.goto('/dashboard');
      // The subscription screen asks the server when it opens and every 15 seconds after that.
      await expect(page.getByTestId('dashboard-page')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toHaveCount(0);
      await waitForSynced(page);
      await expect(page.getByTestId('dashboard-greeting')).toContainText('Nora');
      await page.goto('/profile');
      await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();
      await expect(page.locator('main')).toContainText(email);

      // Still exactly one account, one way in, one session; and that session is real on the server.
      const after = await accountRows(db, email);
      expect(after.users).toHaveLength(1);
      expect(after.providers).toEqual([provider]);
      expect(after.sessions).toBe(1);
      const check = await page.request.get(`${stack.apiBase}/user/blocklist`, { headers: { Authorization: `Bearer ${session.token}`, Origin: stack.webUrl } });
      expect(check.status()).toBe(200);
      await expect(page.getByText('An error occurred')).toHaveCount(0);
    });
  }

  test('a returning Google student is not asked for the study level again, on the same or a new device', async ({ page, browser, db, guard }) => {
    // Until the account is subscribed (a few lines down) it is on the free plan: 402.
    guard.allow('402 (Payment Required)');
    const email = newAddress('returning');

    // First visit: asked once.
    await page.goto('/auth/login');
    await signInWith(page, 'google', email, { name: 'Rita Returning' });
    await expectOnlyStudyLevelAsked(page, email);
    const first = await accountRows(db, email);
    await page.getByTestId('complete-profile-level').selectOption('high_school');
    await page.getByTestId('complete-profile-submit').click();
    await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();
    // Subscribed from here on, so that "in the app" means the dashboard.
    await db.query("UPDATE profiles SET subscription_tier = 'premium' WHERE id = $1::uuid", [first.users[0].id]);
    await page.goto('/dashboard');
    // The subscription screen asks the server when it opens and every 15 seconds after that.
    await expect(page.getByTestId('dashboard-page')).toBeVisible({ timeout: 30_000 });
    await waitForSynced(page);

    // Signs out, comes back with Google: straight to the dashboard.
    await signOut(page);
    expect((await accountRows(db, email)).sessions).toBe(0);
    const levelAsked: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && frame.url().includes('/auth/complete-profile')) levelAsked.push(frame.url());
    });
    await signInWith(page, 'google', email);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByTestId('complete-profile-form')).toHaveCount(0);
    expect(levelAsked).toEqual([]);

    // A device that has never seen this student: the same.
    const context = await browser.newContext();
    await guard.watch(context);
    const other = await context.newPage();
    const askedElsewhere: string[] = [];
    other.on('framenavigated', (frame) => {
      if (frame === other.mainFrame() && frame.url().includes('/auth/complete-profile')) askedElsewhere.push(frame.url());
    });
    await other.goto('/auth/register');
    await signInWith(other, 'google', email.toUpperCase());
    await expect(other.getByTestId('dashboard-page')).toBeVisible();
    expect(askedElsewhere).toEqual([]);
    // Opening the question's address by hand just sends them on.
    await other.goto('/auth/complete-profile');
    await expect(other.getByTestId('dashboard-page')).toBeVisible();
    await expect(other.getByTestId('complete-profile-form')).toHaveCount(0);
    await context.close();

    // One account throughout, with the level given the first time.
    const after = await accountRows(db, email);
    expect(after.users).toHaveLength(1);
    expect(after.users[0].id).toBe(first.users[0].id);
    expect(after.providers).toEqual(['google']);
    expect(after.studentType).toBe('high_school');
    expect(after.sessions).toBe(2);
  });
});

test.describe('Google and Apple sign-in: an existing student', () => {
  test('signing in with Google from a deep link lands in the existing account, on the page that was asked for', async ({ page, user, api, db, stack }) => {
    // The address of this account has been confirmed, as after a normal e-mail verification.
    await db.query('UPDATE "user" SET "emailVerified" = TRUE WHERE id = $1', [user.id]);
    const deck = await api(user).seedDeck({
      name: 'Organic chemistry',
      cards: [
        { question: 'What is an alkane?', answer: 'A saturated hydrocarbon.' },
        { question: 'What is an alkene?', answer: 'A hydrocarbon with a double bond.' },
      ],
    });
    const deepLink = `/flashcards/${deck.id}/study`;

    // Signed out, the student opens the address of a study session.
    await page.goto(deepLink);
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();

    // (the address is typed in capitals: letter case does not make a second account)
    const exchange = page.waitForResponse((response) => response.url() === `${stack.apiBase}/oauth/web/exchange`);
    await signInWith(page, 'google', user.email.toUpperCase());
    const exchanged = (await (await exchange).json()) as { isNewUser?: boolean; notice?: string; user?: { id?: string } };

    // Straight to the study session: not the dashboard, not the study-level question.
    await expect(page).toHaveURL(new RegExp(`${deepLink}$`));
    await expect(page.getByTestId('study-flip')).toBeVisible();
    await expect(page.locator('main')).toContainText(/What is an alk[ae]ne\?/);
    await expect(page.getByTestId('complete-profile-form')).toHaveCount(0);
    await expect(page.getByTestId('dashboard-page')).toHaveCount(0);

    // It is their account: same id, same decks.
    expect(exchanged.isNewUser).toBe(false);
    expect(exchanged.user?.id).toBe(user.id);
    expect(exchanged.notice).toBeUndefined();
    expect((await storedSession(page)).userId).toBe(user.id);
    await page.goto('/flashcards');
    await expect(page.getByTestId('deck-list')).toContainText('Organic chemistry');

    // Nothing about the account was taken away: no second account, the password still
    // works, earlier sessions still work, and no warning was shown.
    const rows = await accountRows(db, user.email);
    expect(rows.users).toHaveLength(1);
    expect(rows.users[0].id).toBe(user.id);
    expect(rows.providers).toEqual(['credential', 'google']);
    expect(rows.hasPassword).toBe(true);
    expect(rows.studentType).toBe('high_school');
    await expect(page.getByTestId('auth-notice')).toHaveCount(0);
    expect((await api(user).get('/user/blocklist')).status).toBe(200);
    const withPassword = await api(user).post('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null });
    expect(withPassword.status).toBe(200);
    expect(await db.query("SELECT 1 FROM security_events WHERE user_id = $1 AND event_type = 'oauth_link_password_removed'", [user.id])).toEqual([]);
  });

  test('signing in with Apple from the Sign-up page of a deep link also lands in the existing account, on that page', async ({ page, user, api, db }) => {
    await db.query('UPDATE "user" SET "emailVerified" = TRUE WHERE id = $1', [user.id]);
    await api(user).seedDeck({ name: 'Spanish verbs', cards: [{ question: 'hablar', answer: 'to speak' }] });

    await page.goto('/flashcards?view=list');
    await expect(page).toHaveURL(/\/auth\/login$/);
    // They wander to Sign-up first: the page they asked for is still remembered.
    await page.getByRole('link', { name: /sign up|create/i }).first().click();
    await expect(page.getByTestId('register-form')).toBeVisible();

    await signInWith(page, 'apple', user.email);

    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await expect(page).toHaveURL(/\/flashcards\?view=list$/);
    await expect(page.getByTestId('deck-list')).toContainText('Spanish verbs');
    await expect(page.getByTestId('complete-profile-form')).toHaveCount(0);
    expect((await storedSession(page)).userId).toBe(user.id);

    const rows = await accountRows(db, user.email);
    expect(rows.users).toHaveLength(1);
    expect(rows.providers).toEqual(['apple', 'credential']);
    expect(rows.hasPassword).toBe(true);

    // Later, with no page in mind, the same student lands on the dashboard.
    await signOut(page);
    await signInWith(page, 'apple', user.email);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await expect(page).toHaveURL(/\/dashboard$/);
    expect((await accountRows(db, user.email)).providers).toEqual(['apple', 'credential']);
  });

  test('an account whose address was never verified: Google sign-in takes it over safely, exactly as documented', async ({ page, user, api, db, newDevice, stack, guard }) => {
    // The other device finds its session ended: its requests are answered 401, and the app logs the ones it made.
    guard.allow('status of 401', 'status code 401');
    // (docs/DATABASE_AND_AUTH.md, "Linking Google or Apple to an existing account")
    // Somebody signed up with this address and a password; nobody ever confirmed the address.
    expect((await accountRows(db, user.email)).users[0].verified).toBe(false);
    await api(user).seedDeck({ name: 'Deck made before the takeover', cards: [{ question: 'Q', answer: 'A' }] });
    // That somebody is signed in on a device of their own.
    const earlier = await newDevice(user, { route: '/flashcards' });
    await expect(earlier.page.getByTestId('deck-list')).toContainText('Deck made before the takeover');
    const before = await accountRows(db, user.email);
    expect(before.hasPassword).toBe(true);
    expect(before.sessions).toBe(2);

    // The owner of the address signs in with Google.
    await page.goto('/auth/login');
    const exchange = page.waitForResponse((response) => response.url() === `${stack.apiBase}/oauth/web/exchange`);
    await signInWith(page, 'google', user.email);
    const exchanged = (await (await exchange).json()) as { isNewUser?: boolean; notice?: string; user?: { id?: string } };
    await expect(page.getByTestId('dashboard-page')).toBeVisible();

    // The exchange says what happened, and the web app tells the person.
    expect(exchanged.notice).toBe('password_reset_required');
    expect(exchanged.user?.id).toBe(user.id);
    expect(exchanged.isNewUser).toBe(false);
    const notice = page.getByTestId('auth-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Because you signed in with Google, password sign-in for this account was turned off for your security.');
    await expect(notice).toContainText('Use "Forgot password" if you want to set a new password.');

    // The address is marked verified; the password is removed; a security event is written.
    const after = await accountRows(db, user.email);
    expect(after.users).toHaveLength(1);
    expect(after.users[0]).toMatchObject({ id: user.id, verified: true });
    expect(after.providers).toEqual(['google']);
    expect(after.hasPassword).toBe(false);
    const events = await db.query<{ details: { provider?: string; sessionsRevoked?: number } }>(
      "SELECT details FROM security_events WHERE user_id = $1 AND event_type = 'oauth_link_password_removed'",
      [user.id],
    );
    expect(events).toHaveLength(1);
    expect(events[0].details.provider).toBe('google');
    expect(events[0].details.sessionsRevoked).toBe(2);

    // Every session that existed before is ended; only the new one is left.
    expect(after.sessions).toBe(1);
    expect((await api(user).get('/user/blocklist')).status).toBe(401);
    expect((await api(user).get('/user/blocklist', { token: earlier.token })).status).toBe(401);
    expect((await api(user).get('/user/blocklist', { token: (await storedSession(page)).token })).status).toBe(200);
    // The old password no longer signs anybody in.
    const oldPassword = await api(user).post('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null });
    expect(oldPassword.status).toBe(400);
    expect(JSON.stringify(oldPassword.data)).not.toContain('token');
    // The device that was signed in before is sent to Sign-in.
    await earlier.page.goto('/dashboard');
    await expect(earlier.page).toHaveURL(/\/auth\/login/);
    await expect(earlier.page.getByTestId('login-form')).toBeVisible();

    // The account itself and all its study data stay.
    expect((await storedSession(page)).userId).toBe(user.id);
    expect(after.studentType).toBe('high_school');
    await page.goto('/flashcards');
    await expect(page.getByTestId('deck-list')).toContainText('Deck made before the takeover');
    // The message stays until it is dismissed, also over a reload, and then it is gone for good.
    await expect(notice).toBeVisible();
    await page.reload();
    await expect(notice).toBeVisible();
    await notice.getByTestId('auth-notice-dismiss').click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await expect(notice).toHaveCount(0);

    // "Forgot password" sets password sign-in up again, as the message says.
    expect((await api(user).post('/auth/forget-password', { email: user.email }, { token: null })).status).toBe(200);
    const link = await db.one<{ identifier: string }>("SELECT identifier FROM verification WHERE value = $1 AND identifier LIKE 'reset-password:%' ORDER BY \"createdAt\" DESC LIMIT 1", [user.id]);
    const fresh = `Zr9!${crypto.randomBytes(9).toString('hex')}Qw`;
    const reset = await api(user).post('/auth/reset-password', { token: (link?.identifier ?? '').slice('reset-password:'.length), newPassword: fresh }, { token: null });
    expect(reset.status).toBe(200);
    expect((await api(user).post('/auth/sign-in/email', { email: user.email, password: fresh }, { token: null })).status).toBe(200);
    expect((await api(user).post('/auth/sign-in/email', { email: user.email, password: user.password }, { token: null })).status).toBe(400);
    // Next time, Google is simply a second way into the same account: no warning again.
    const again = await accountRows(db, user.email);
    expect(again.users).toHaveLength(1);
    expect(again.providers).toEqual(['credential', 'google']);
  });
});

test.describe('Google and Apple sign-in: when it does not go through', () => {
  test('cancelling at the provider returns to a readable message and then to Sign-in, signed out', async ({ page, db, stack, guard }) => {
    // The second, successful attempt makes a new account, which is on the free plan: 402.
    guard.allow('402 (Payment Required)');
    const email = newAddress('cancel');
    await page.goto('/auth/login');
    await openStandIn(page, 'google');
    // What Google does when the person presses "Cancel": it returns with an error instead of a code.
    const state = await page.locator('input[name="state"]').inputValue();
    await page.goto(`${stack.apiUrl}/api/oauth/web/google/callback?error=access_denied&state=${encodeURIComponent(state)}`);

    await expect(page).toHaveURL(`${stack.webUrl}/auth/callback`);
    const problem = page.getByTestId('oauth-callback-error');
    await expect(problem).toBeVisible();
    await expect(problem).toHaveAttribute('role', 'alert');
    await expect(problem.getByRole('heading', { level: 1 })).toHaveText("Sign-in didn't finish");
    await expect(problem).toContainText('Sign-in was cancelled. You can try again whenever you like.');
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    await expect(page.getByText('access_denied')).toHaveCount(0);

    // Nobody is signed in and nothing was created.
    expect((await storedSession(page)).token).toBeNull();
    expect((await accountRows(db, email)).users).toEqual([]);

    await problem.getByTestId('oauth-callback-back').click();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect(page.getByTestId('oauth-google')).toBeVisible();
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/auth\/login$/);

    // Trying again straight away works.
    await signInWith(page, 'google', email);
    await expect(page).toHaveURL(/\/auth\/complete-profile/);
    expect((await accountRows(db, email)).users).toHaveLength(1);
  });

  for (const provider of ['google', 'apple'] as const) {
    test(`an address ${PROVIDER_NAME[provider]} has not verified is refused with a readable message; no account is created or linked`, async ({ page, user, db }) => {
      const stranger = newAddress(`unverified-${provider}`);

      // A new address.
      await page.goto('/auth/register');
      await signInWith(page, provider, stranger, { verified: false });
      const problem = page.getByTestId('oauth-callback-error');
      await expect(problem).toBeVisible();
      await expect(problem.getByRole('heading', { level: 1 })).toHaveText("Sign-in didn't finish");
      await expect(problem).toContainText("That account's email address hasn't been verified by the provider, so we can't use it to sign you in.");
      await expect(page.getByText('An error occurred')).toHaveCount(0);
      expect((await storedSession(page)).token).toBeNull();
      expect((await accountRows(db, stranger)).users).toEqual([]);

      // The address of an existing account: it is not linked, and nothing about it changes.
      const before = await accountRows(db, user.email);
      await problem.getByTestId('oauth-callback-back').click();
      await expect(page.getByTestId('login-form')).toBeVisible();
      await signInWith(page, provider, user.email, { verified: false });
      await expect(page.getByTestId('oauth-callback-error')).toContainText("hasn't been verified by the provider");
      expect((await storedSession(page)).token).toBeNull();
      expect(await accountRows(db, user.email)).toEqual(before);
      expect(before.providers).toEqual(['credential']);
      await page.goto('/dashboard');
      await expect(page).toHaveURL(/\/auth\/login$/);
    });
  }

  test('a callback that does not belong to a sign-in started in this browser is refused', async ({ page, db, stack }) => {
    await page.goto('/auth/login');
    await openStandIn(page, 'google');
    const sessionsBefore = (await db.query('SELECT 1 FROM session')).length;

    // A made-up answer "from Google": wrong state, made-up code.
    await page.goto(`${stack.apiUrl}/api/oauth/web/google/callback?code=${crypto.randomBytes(16).toString('hex')}&state=${crypto.randomBytes(16).toString('hex')}`);
    await expect(page).toHaveURL(`${stack.webUrl}/auth/callback`);
    const problem = page.getByTestId('oauth-callback-error');
    await expect(problem).toBeVisible();
    await expect(problem.getByRole('heading', { level: 1 })).toHaveText("Sign-in didn't finish");
    await expect(problem.locator('p')).toHaveText(/(start again|try again)\.$/i);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect((await storedSession(page)).token).toBeNull();

    // The callback page opened with nothing at all.
    await page.goto('/auth/callback');
    await expect(page.getByTestId('oauth-callback-error')).toContainText('This sign-in link is incomplete. Please sign in again.');
    await page.getByTestId('oauth-callback-back').click();
    await expect(page.getByTestId('login-form')).toBeVisible();
    expect((await db.query('SELECT 1 FROM session')).length).toBeGreaterThanOrEqual(sessionsBefore);
    expect((await storedSession(page)).token).toBeNull();
  });

  test('the one-time sign-in code works once: a replay is refused and signs nobody in', async ({ page, browser, user, api, db, stack, guard }) => {
    // The replayed code is refused with 400, which the second browser logs; the new account is on the free plan (402).
    guard.allow('status of 400', '402 (Payment Required)');
    const email = newAddress('replay');

    // A complete sign-in, watching the code the web app exchanges for the session.
    await page.goto('/auth/login');
    const exchangeRequest = page.waitForRequest((request) => request.url() === `${stack.apiBase}/oauth/web/exchange` && request.method() === 'POST');
    await signInWith(page, 'google', email);
    const code = ((await exchangeRequest).postDataJSON() as { code: string }).code;
    expect(code.length).toBeGreaterThanOrEqual(20);
    await expect(page).toHaveURL(/\/auth\/complete-profile/);
    const account = await accountRows(db, email);
    expect(account.sessions).toBe(1);
    // The session token itself never travelled in an address.
    const token = (await storedSession(page)).token as string;
    expect(code).not.toBe(token);

    // Somebody who saw the code replays it, seconds later.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const replay = await api(user).post<{ token?: string; user?: unknown; error?: { code?: string; message?: string } }>('/oauth/web/exchange', { code }, { token: null });
      expect(replay.status, `replay ${attempt}`).toBe(400);
      expect(replay.data.error?.code).toBe('INVALID_CODE');
      expect(replay.data.error?.message).toBe('This sign-in link is invalid, has expired or was already used. Please sign in again.');
      expect(replay.data.token).toBeUndefined();
      expect(replay.data.user).toBeUndefined();
      expect(replay.headers.get('set-cookie') ?? '').not.toContain('session_token=');
    }
    // A code that never existed, and no code at all, are refused the same way.
    expect((await api(user).post('/oauth/web/exchange', { code: crypto.randomBytes(32).toString('base64url') }, { token: null })).status).toBe(400);
    expect((await api(user).post('/oauth/web/exchange', {}, { token: null })).status).toBe(400);

    // The same replay in a browser: the callback address with the used code.
    const context = await browser.newContext();
    await guard.watch(context);
    const thief = await context.newPage();
    await thief.goto(`/auth/callback#code=${encodeURIComponent(code)}&next=%2Fdashboard`);
    const problem = thief.getByTestId('oauth-callback-error');
    await expect(problem).toBeVisible();
    await expect(problem.getByRole('heading', { level: 1 })).toHaveText("Sign-in didn't finish");
    await expect(problem).toContainText('This sign-in link has expired or was already used. Please sign in again.');
    await expect(thief.getByText('An error occurred')).toHaveCount(0);
    expect((await storedSession(thief)).token).toBeNull();
    expect((await context.cookies(stack.apiUrl)).filter((cookie) => cookie.name.includes('session_token'))).toEqual([]);
    await thief.goto('/dashboard');
    await expect(thief).toHaveURL(/\/auth\/login$/);
    await context.close();

    // No session was made by any of it, and the real one still works.
    expect((await accountRows(db, email)).sessions).toBe(1);
    expect((await api(user).get('/user/blocklist', { token })).status).toBe(200);
  });
});
