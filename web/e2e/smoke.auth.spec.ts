import { test, expect, generatePassword, waitForSynced, STORAGE_KEYS } from './support/fixtures';

const PAYWALL_HEADING = 'Web access is for subscribers';

test.describe('sign-up, sign-in and sign-out through the real pages', () => {
  test('sign-up asks only for name, e-mail, password and study level, and signs the student in at once', async ({ page, guard, db, setTier, stack }) => {
    // A new account has no subscription, so its first sync is refused (402) until it has one.
    guard.allow('402 (Payment Required)');

    const email = `e2e-signup-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
    const password = generatePassword();

    await page.goto('/auth/register');
    await page.getByTestId('register-name').fill('Sam Signup');
    await page.getByTestId('register-email').fill(email);
    await page.getByTestId('register-password').fill(password);
    await page.getByTestId('register-confirm-password').fill(password);
    await page.getByTestId('register-study-level').selectOption('college');
    await page.getByTestId('register-terms').check();

    const signUp = page.waitForRequest((request) => request.url() === `${stack.apiBase}/auth/sign-up/email` && request.method() === 'POST');
    await page.getByTestId('register-submit').click();
    const sent = (await signUp).postDataJSON() as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['email', 'name', 'password', 'studentType']);

    // Signed in straight away: no "check your inbox" step.
    await expect(page).toHaveURL(/\/dashboard$/);
    expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.token)).toBeTruthy();

    const account = await db.one<{ id: string; emailVerified: boolean; role: string; student_type: string; subscription_tier: string; platform: string }>(
      `SELECT u.id, u."emailVerified", u.role, p.student_type, p.subscription_tier, s.platform
         FROM "user" u JOIN profiles p ON p.id = u.uid JOIN session s ON s."userId" = u.id
        WHERE u.email = $1`,
      [email],
    );
    expect(account).toMatchObject({ emailVerified: false, role: 'user', student_type: 'college', subscription_tier: 'free', platform: 'web' });

    // The web app is for subscribers: a brand-new (free) account is told so …
    await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();

    // "Check now" asks the server; nothing has been bought, so the answer is the same.
    const asked = page.waitForResponse((response) => response.url() === `${stack.apiBase}/user/subscription`);
    await page.getByRole('button', { name: /check now/i }).click();
    expect(((await (await asked).json()) as { tier: string }).tier).toBe('free');
    await expect(page.getByRole('button', { name: /check now/i })).toBeEnabled();
    await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();

    // The subscription is bought in the mobile app. The page notices by itself
    // (it asks every 15 seconds) and lets the student in — no reload, no new sign-in.
    await setTier({ id: account!.id } as never, 'premium');
    await expect(page.getByTestId('dashboard-page')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('dashboard-greeting')).toContainText('Sam Signup');
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');
  });

  test('sign-out ends the session; protected pages then lead to sign-in', async ({ signedInPage: page, user, api }) => {
    await expect(page.getByTestId('dashboard-page')).toBeVisible();

    await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
    await page.getByRole('button', { name: 'Logout' }).last().click();

    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect
      .poll(() => page.evaluate((keys) => [localStorage.getItem(keys.token), localStorage.getItem(keys.user)], STORAGE_KEYS))
      .toEqual([null, null]);

    // The server no longer knows the session (the app tells it while the sign-in page is already showing).
    await expect.poll(async () => (await api(user).get('/auth/get-session')).data, { message: 'the server ends the session' }).toBeNull();
    expect((await api(user).get('/sync/pull?cursor=0')).status).toBe(401);

    // A protected address — typed in, or reloaded — shows sign-in instead.
    for (const route of ['/flashcards', '/dashboard', '/settings']) {
      await page.goto(route);
      await expect(page).toHaveURL(/\/auth\/login$/);
      await expect(page.getByTestId('login-form')).toBeVisible();
    }
  });

  test('sign-in through the form; a reload keeps the student signed in', async ({ page, createUser }) => {
    const user = await createUser({ name: 'Rita Returning' });

    // Start at a protected page: sign-in is offered, then the student lands where they were going.
    await page.goto('/flashcards');
    await expect(page).toHaveURL(/\/auth\/login$/);
    await page.getByTestId('login-email').fill(user.email);
    await page.getByTestId('login-password').fill(user.password);
    await page.getByTestId('login-submit').click();

    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await expect(page).toHaveURL(/\/flashcards$/);
    await waitForSynced(page);

    await page.reload();
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await expect(page).toHaveURL(/\/flashcards$/);

    await page.goto('/dashboard');
    await expect(page.getByTestId('dashboard-greeting')).toContainText('Rita Returning');

    // The header says where saving stands, and nothing asks to be reviewed.
    await waitForSynced(page);
    const status = page.getByTestId('save-status');
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute('data-state', 'saved');
    await expect(status).toContainText('All changes saved');
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
  });

  test('a wrong password is refused with a clear message and no session', async ({ page, createUser, guard }) => {
    // The refusal is an HTTP 400 on purpose.
    guard.allow('status of 400');
    const user = await createUser();

    await page.goto('/auth/login');
    await page.getByTestId('login-email').fill(user.email);
    await page.getByTestId('login-password').fill(`${user.password}-wrong`);
    await page.getByTestId('login-submit').click();

    await expect(page.getByText('Invalid email or password').first()).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/login$/);
    expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.token)).toBeNull();
  });
});
