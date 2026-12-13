import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, generatePassword, waitForSynced, STORAGE_KEYS, SESSION_COOKIE, type ApiClient, type Db, type TestUser } from './support/fixtures';

const PAYWALL_HEADING = 'Web access is for subscribers';
const TOASTS = '#_rht_toaster [role="status"]';

// Several of these tests sign in many times or drive two browsers; the machine is shared with other suites.
test.describe.configure({ timeout: 240_000 });

const newAddress = (label: string): string => `e2e-${label}-${crypto.randomBytes(6).toString('hex')}@example.com`;

interface UserRow {
  id: string;
  role: string | null;
  verified: boolean;
}

async function userRows(db: Db, email: string): Promise<UserRow[]> {
  return db.query<UserRow>('SELECT id, role, "emailVerified" AS verified FROM "user" WHERE lower(email) = lower($1)', [email]);
}

async function sessionCount(db: Db, user: Pick<TestUser, 'id'>): Promise<number> {
  return (await db.query('SELECT 1 FROM session WHERE "userId" = $1', [user.id])).length;
}

/** The stored hash of the account's password. */
async function passwordHash(db: Db, user: Pick<TestUser, 'id'>): Promise<string> {
  const row = await db.one<{ password: string | null }>(`SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [user.id]);
  if (!row?.password) throw new Error(`No stored password for user ${user.id}`);
  return row.password;
}

async function storedToken(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.token);
}

/** Fills the Sign-in form and submits it. */
async function submitSignIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
}

/** Signs out through the app's own menu and waits for the Sign-in page. */
async function signOut(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
  await page.getByRole('button', { name: 'Logout' }).last().click();
  await expect(page).toHaveURL(/\/auth\/login/);
  await expect(page.getByTestId('login-form')).toBeVisible();
}

/** Signs in through the API with nothing but an address and a password (never a stored token). */
function signInOverApi(client: ApiClient, email: string, password: string) {
  return client.post<{ token?: string; user?: { id?: string }; error?: { code?: string; message?: string; retryAfter?: number } }>(
    '/auth/sign-in/email',
    { email, password },
    { token: null },
  );
}

test.describe('sign-up cannot make an administrator', () => {
  test('the Sign-up form offers nothing but name, e-mail, password, study level and the terms, and makes an ordinary student', async ({ page, db, guard }) => {
    // A new account is on the free plan: the server answers its feature requests with 402.
    guard.allow('402 (Payment Required)');
    await page.goto('/auth/register');
    const form = page.getByTestId('register-form');
    await expect(form).toBeVisible();

    // Every control of the form, by what it is for.
    const controls = await form.locator('input, select, textarea').evaluateAll((elements) =>
      elements.map((element) => `${element.tagName.toLowerCase()}:${element.getAttribute('data-testid') ?? element.getAttribute('name') ?? element.id}`),
    );
    expect(controls).toEqual([
      'input:register-name',
      'input:register-email',
      'input:register-password',
      'input:register-confirm-password',
      'select:register-study-level',
      'input:register-terms',
    ]);
    // The only choice is the study level, and "administrator" is not one of them.
    const levels = await form.getByTestId('register-study-level').locator('option').evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value).filter(Boolean));
    expect(levels).toEqual(['elementary', 'middle_school', 'high_school', 'college', 'adult']);
    await expect(page.locator('input[type="hidden"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/\b(admin|administrator|role|staff|teacher account)\b/i);

    // A student signs up through it, while the page is made to send admin fields along
    // (as somebody editing the request in the browser's developer tools would).
    const email = newAddress('signup');
    const password = generatePassword();
    await form.getByTestId('register-name').fill('Sam Signup');
    await form.getByTestId('register-email').fill(email);
    await form.getByTestId('register-password').fill(password);
    await form.getByTestId('register-confirm-password').fill(password);
    await form.getByTestId('register-study-level').selectOption('college');
    await form.getByTestId('register-terms').check();
    const sent = page.waitForRequest((request) => request.url().endsWith('/api/auth/sign-up/email') && request.method() === 'POST');
    await form.getByTestId('register-submit').click();
    const body = (await sent).postDataJSON() as Record<string, unknown>;
    // What the form really sends: nothing about roles or plans.
    expect(Object.keys(body).filter((key) => /role|admin|tier|plan|verified|subscription/i.test(key))).toEqual([]);

    // Signed in as a new account, on the free plan (the web app shows its subscription screen).
    await expect(page.getByRole('heading', { name: PAYWALL_HEADING })).toBeVisible();
    const rows = await userRows(db, email);
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('user');
    expect(rows[0].verified).toBe(false);
    const profile = await db.one<{ subscription_tier: string; student_type: string }>('SELECT subscription_tier, student_type FROM profiles WHERE id = $1::uuid', [rows[0].id]);
    expect(profile).toEqual({ subscription_tier: 'free', student_type: 'college' });
  });

  test('a sign-up request that asks for the admin role, a paid plan or a verified address is refused, and no account is made', async ({ user, api, db }) => {
    const client = api(user);
    const password = generatePassword();
    const attempts: Array<Record<string, unknown>> = [
      { role: 'admin' },
      { role: 'user' },
      { isAdmin: true },
      { is_admin: true },
      { admin: true },
      { emailVerified: true },
      { metadata: { role: 'admin' } },
      { id: crypto.randomUUID() },
      { subscription_tier: 'ultra' },
      { subscriptionTier: 'premium' },
      { tier: 'ultra' },
    ];
    for (const extra of attempts) {
      const email = newAddress('role');
      const response = await client.post<{ token?: string; error?: { message?: string } }>(
        '/auth/sign-up/email',
        { email, password, name: 'Rhea Role', studentType: 'college', ...extra },
        { token: null },
      );
      expect(response.status, JSON.stringify(extra)).toBe(400);
      expect(response.data.token, JSON.stringify(extra)).toBeUndefined();
      expect(await userRows(db, email), JSON.stringify(extra)).toEqual([]);
    }

    // Hidden one level down, or as a query string, it is not picked up either:
    // whatever the server answers, nobody becomes an administrator.
    for (const [index, body] of [{ user: { role: 'admin' } }, { data: { role: 'admin' } }, { additionalFields: { role: 'admin' } }, {}].entries()) {
      const email = newAddress('nested');
      const route = index === 3 ? '/auth/sign-up/email?role=admin' : '/auth/sign-up/email';
      const response = await client.post<{ token?: string }>(route, { email, password, name: 'Nia Nested', studentType: 'college', ...body }, { token: null });
      expect([200, 400]).toContain(response.status);
      const rows = await userRows(db, email);
      if (response.status === 200) {
        expect(rows).toHaveLength(1);
        expect(rows[0].role).toBe('user');
        expect(rows[0].verified).toBe(false);
        // And the session it got is an ordinary student's.
        expect((await client.get('/admin/users', { token: response.data.token })).status).toBe(403);
      } else {
        expect(rows).toEqual([]);
      }
    }

    // An existing student cannot promote themselves afterwards.
    for (const body of [{ role: 'admin' }, { name: 'Still a student', role: 'admin' }, { emailVerified: true }, { metadata: { role: 'admin' } }]) {
      expect((await client.request('PATCH', '/auth/update-user', { body })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await client.put('/user/profile', { role: 'admin', name: user.name })).status).not.toBe(500);
    expect(await userRows(db, user.email)).toEqual([{ id: user.id, role: 'user', verified: false }]);
    // The admin area stays closed to them.
    for (const route of ['/admin/users', '/admin/stats', '/admin/models', '/admin/settings', '/admin/rate-limits']) {
      expect([403, 404], route).toContain((await client.get(route)).status);
    }
    expect((await client.post('/feature-flags', { key: 'web_login', enabled: false })).status).toBe(403);

    // There is no administrator in this database at all: none was made by any of the above.
    expect(await db.query(`SELECT 1 FROM "user" WHERE role = 'admin'`)).toEqual([]);
  });
});

test.describe('signing out', () => {
  test('ends the session on the server: the old token and cookie are refused everywhere, other devices stay signed in', async ({ signedInPage: page, user, api, db, newDevice, context, stack }) => {
    const client = api(user);
    const token = (await storedToken(page)) as string;
    expect(token).toBe(user.token);
    const other = await newDevice(user);
    expect(await sessionCount(db, user)).toBe(2);
    expect((await client.get('/auth/me')).status).toBe(200);

    await signOut(page);

    // On this device nothing is left …
    expect(await storedToken(page)).toBeNull();
    expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.user)).toBeNull();
    expect((await context.cookies(stack.apiUrl)).filter((cookie) => cookie.name === SESSION_COOKIE && cookie.value)).toEqual([]);
    // … and on the server the session row is gone.
    expect(await db.query('SELECT 1 FROM session WHERE token = $1', [token])).toEqual([]);
    expect(await sessionCount(db, user)).toBe(1);

    // Somebody who copied the token before the sign-out gets nothing with it.
    for (const route of ['/auth/me', '/user/blocklist', '/sync/pull?cursor=0&limit=10', '/chat/history', '/files/list', '/user/profile']) {
      const response = await client.get(route, { token });
      expect(response.status, `GET ${route} with the old token`).toBe(401);
      expect(JSON.stringify(response.data)).not.toContain(user.email);
    }
    expect((await client.post('/sync/push', { deviceId: 'old-device', ops: [] }, { token })).status).toBe(401);
    // It cannot be renewed …
    expect((await client.post('/auth/refresh-token', {}, { token })).status).toBe(401);
    expect((await client.post('/auth/session/extend-session', {}, { token })).status).toBe(401);
    // … not as a cookie either …
    const asCookie = await client.get('/auth/me', { token: null, headers: { Cookie: `${SESSION_COOKIE}=${token}` } });
    expect(asCookie.status).toBe(401);
    // … and the server reports "no session" for it.
    const session = await client.get<unknown>('/auth/get-session', { token });
    expect(session.status).toBe(200);
    expect(session.data).toBeNull();

    // The browser stays signed out: protected pages, reload and "back" all lead to Sign-in.
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/auth\/login$/);
    await page.reload();
    await expect(page.getByTestId('login-form')).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('dashboard-page')).toHaveCount(0);
    await page.goto('/settings');
    await expect(page).toHaveURL(/\/auth\/login$/);

    // The student's other device was not signed out by this.
    expect((await client.get('/auth/me', { token: other.token })).status).toBe(200);
    await other.page.reload();
    await expect(other.page.getByTestId('dashboard-page')).toBeVisible();

    // Signing in again gives a new session, not the old one back.
    // (and it opens the page that was asked for just before: Settings)
    await submitSignIn(page, user.email, user.password);
    await expect(page.getByTestId('settings-page')).toBeVisible();
    const fresh = (await storedToken(page)) as string;
    expect(fresh).not.toBe(token);
    expect((await client.get('/auth/me', { token: fresh })).status).toBe(200);
    expect((await client.get('/auth/me', { token })).status).toBe(401);
  });
});

test.describe('changing the password', () => {
  test('keeps the student signed in where they changed it, ends their other sessions, and from then on only the new password works', async ({
    signedInPage: page,
    user,
    api,
    db,
    newDevice,
    guard,
  }) => {
    // Wrong passwords are refused with 400; the other device's ended session with 401 (which the app logs).
    guard.allow('status of 400', 'status of 401', 'status code 401');
    const client = api(user);
    const oldPassword = user.password;
    const newPassword = generatePassword();
    // A second device, signed in before the change.
    const second = await newDevice(user);
    expect(await sessionCount(db, user)).toBe(2);
    const hashBefore = await passwordHash(db, user);

    await page.goto('/profile');
    await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Change Password' }).click();
    const dialog = page.locator('form').filter({ has: page.getByText('Confirm New Password') });
    await expect(page.getByRole('heading', { level: 3, name: 'Change Password' })).toBeVisible();
    const fields = dialog.locator('input');
    await expect(fields).toHaveCount(3);

    // A wrong current password changes nothing and signs nobody out.
    await fields.nth(0).fill(`${oldPassword}-nope`);
    await fields.nth(1).fill(newPassword);
    await fields.nth(2).fill(newPassword);
    const refused = page.waitForResponse((response) => response.url().endsWith('/api/auth/change-password'));
    await dialog.getByRole('button', { name: 'Change Password' }).click();
    expect((await refused).status()).toBe(400);
    await expect(page.locator(TOASTS).last()).toBeVisible();
    await expect(page.locator(TOASTS).filter({ hasText: 'Password changed successfully' })).toHaveCount(0);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect(await passwordHash(db, user)).toBe(hashBefore);
    expect(await sessionCount(db, user)).toBe(2);
    await expect(page.getByRole('heading', { level: 3, name: 'Change Password' })).toBeVisible();

    // The right current password.
    await fields.nth(0).fill(oldPassword);
    await fields.nth(1).fill(newPassword);
    await fields.nth(2).fill(newPassword);
    const accepted = page.waitForResponse((response) => response.url().endsWith('/api/auth/change-password'));
    await dialog.getByRole('button', { name: 'Change Password' }).click();
    expect((await accepted).status()).toBe(200);
    await expect(page.locator(TOASTS).filter({ hasText: 'Password changed successfully' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'Change Password' })).toHaveCount(0);

    // ── this tab is still signed in, with the session it had ──
    expect(await storedToken(page)).toBe(user.token);
    expect((await client.get('/auth/me')).status).toBe(200);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();
    await page.goto('/flashcards');
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await waitForSynced(page);
    // and it can still save work
    const deck = await client.seedDeck({ name: 'Made after the password change' });
    expect(deck.id).toBeTruthy();

    // ── the server: new hash, one session left (this one), and a record of the change ──
    const hashAfter = await passwordHash(db, user);
    expect(hashAfter).not.toBe(hashBefore);
    expect(hashAfter).not.toContain(newPassword);
    expect(await db.query<{ token: string }>('SELECT token FROM session WHERE "userId" = $1', [user.id])).toEqual([{ token: user.token }]);
    expect(await db.query("SELECT 1 FROM security_events WHERE user_id = $1 AND event_type = 'password_changed'", [user.id])).toHaveLength(1);

    // ── the second device, signed in before the change, is signed out (as documented:
    //    "changing the password ends every other session of the account") ──
    expect((await client.get('/auth/me', { token: second.token })).status).toBe(401);
    await second.page.goto('/flashcards');
    await expect(second.page).toHaveURL(/\/auth\/login/);
    await expect(second.page.getByTestId('login-form')).toBeVisible();
    // It gets back in with the new password, and only with the new one.
    await submitSignIn(second.page, user.email, oldPassword);
    await expect(second.page.getByText('Invalid email or password').first()).toBeVisible();
    await expect(second.page).toHaveURL(/\/auth\/login/);
    await submitSignIn(second.page, user.email, newPassword);
    await expect(second.page.getByTestId('flashcards-page').or(second.page.getByTestId('dashboard-page'))).toBeVisible();
    await second.page.goto('/flashcards');
    await expect(second.page.getByTestId('deck-list')).toContainText('Made after the password change');

    // ── the first device signs out and back in: the old password is refused, the new one works ──
    await signOut(page);
    await submitSignIn(page, user.email, oldPassword);
    await expect(page.getByText('Invalid email or password').first()).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/login$/);
    expect(await storedToken(page)).toBeNull();
    await submitSignIn(page, user.email, newPassword);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    expect((await signInOverApi(client, user.email, oldPassword)).status).toBe(400);
    expect((await signInOverApi(client, user.email, newPassword)).status).toBe(200);
  });
});

test.describe('sign-in rate limits', () => {
  test('fifteen students sign in one after another from the same address, and none of them is held up', async ({ page, createUser, api }) => {
    const students: TestUser[] = [];
    for (let index = 0; index < 15; index += 1) students.push(await createUser({ name: `Classmate ${index + 1}` }));
    // One classroom: every request comes from the same network address.
    const classroom = `10.201.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}`;
    const from = (student: TestUser) => api({ ...student, clientAddress: classroom });

    // A few of them mistype their password first, as people do.
    for (const student of students.slice(0, 5)) {
      expect((await signInOverApi(from(student), student.email, `${student.password}x`)).status).toBe(400);
    }

    // Fifteen successful sign-ins in a row.
    const statuses: number[] = [];
    for (const student of students) {
      const response = await signInOverApi(from(student), student.email, student.password);
      statuses.push(response.status);
      expect(response.data.user?.id, student.email).toBe(student.id);
      expect(response.data.token, student.email).toBeTruthy();
      expect((await from(student).get('/auth/me', { token: response.data.token })).status).toBe(200);
    }
    expect(statuses).toEqual(new Array(15).fill(200));

    // And again straight away: thirty in a row is fine too.
    for (const student of students) {
      expect((await signInOverApi(from(student), student.email, student.password)).status, student.email).toBe(200);
    }

    // The same in a real browser (its own address, shared by every page of this test):
    // four students use the same computer one after another.
    for (const student of students.slice(0, 4)) {
      await page.goto('/auth/login');
      await submitSignIn(page, student.email, student.password);
      await expect(page.getByTestId('dashboard-page')).toBeVisible();
      await expect(page.getByTestId('dashboard-greeting')).toContainText(student.name.split(' ')[0]);
      expect(JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.user)) as string).id).toBe(student.id);
      await waitForSynced(page);
      await signOut(page);
    }
    await expect(page.getByText(/too many/i)).toHaveCount(0);
  });

  test('guessing one student\'s password is stopped with a clear "too many attempts" message, while a classmate on the same address signs in', async ({
    page,
    createUser,
    api,
    db,
    guard,
    stack,
  }) => {
    // Wrong passwords are answered 400 and, once the limit is reached, 429.
    guard.allow('status of 400', 'status of 429');
    const victim = await createUser({ name: 'Vera Victim' });
    const classmate = await createUser({ name: 'Cleo Classmate' });
    const sessionsBefore = await sessionCount(db, victim);

    await page.goto('/auth/login');

    // Three wrong guesses typed into the form: each is an ordinary "wrong password".
    for (let guess = 1; guess <= 3; guess += 1) {
      const answered = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in/email'));
      await submitSignIn(page, victim.email, `Wrong-guess-${guess}!a`);
      expect((await answered).status(), `guess ${guess}`).toBe(400);
      await expect(page.getByText('Invalid email or password').first()).toBeVisible();
      await expect(page.getByTestId('login-submit')).toBeEnabled();
    }
    await expect(page.getByText(/too many/i)).toHaveCount(0);

    // Seven more from the same browser, without the typing (10 failures is the limit).
    const guessAtApi = (password: string) =>
      page.evaluate(
        async ({ url, email, guess }) => {
          const response = await fetch(url, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: guess }) });
          const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string; retryAfter?: number; retryable?: boolean } } | null;
          return { status: response.status, error: body?.error ?? null };
        },
        { url: `${stack.apiBase}/auth/sign-in/email`, email: victim.email, guess: password },
      );
    for (let guess = 4; guess <= 10; guess += 1) {
      expect((await guessAtApi(`Wrong-guess-${guess}!a`)).status, `guess ${guess}`).toBe(400);
    }

    // The eleventh guess, typed into the form again: refused before the password is even looked at.
    const limited = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in/email'));
    await submitSignIn(page, victim.email, 'Wrong-guess-11!a');
    const refusal = await limited;
    expect(refusal.status()).toBe(429);
    expect(Number(refusal.headers()['retry-after'])).toBeGreaterThan(0);
    expect(Number(refusal.headers()['retry-after'])).toBeLessThanOrEqual(15 * 60);
    const refusalBody = (await refusal.json()) as { error: { code: string; message: string; retryAfter: number; retryable: boolean } };
    expect(refusalBody.error.code).toBe('RATE_LIMITED');
    expect(refusalBody.error.message).toBe('Too many failed sign-in attempts for this account. Please wait a few minutes and try again.');
    expect(refusalBody.error.retryable).toBe(true);
    // What the student reads.
    const message = page.locator(TOASTS).filter({ hasText: /Too many attempts\. Try again in (\d+ minutes?|a few minutes)\./ });
    await expect(message).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect(page.getByTestId('login-submit')).toBeEnabled();
    expect(await storedToken(page)).toBeNull();
    // More guesses stay refused, and none of them made a session.
    const later = await guessAtApi('Wrong-guess-12!a');
    expect(later.status).toBe(429);
    expect(later.error?.code).toBe('RATE_LIMITED');
    expect(await sessionCount(db, victim)).toBe(sessionsBefore);

    // A classmate at the same computer signs in without any trouble …
    await submitSignIn(page, classmate.email, classmate.password);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await expect(page.getByTestId('dashboard-greeting')).toContainText('Cleo');
    expect(JSON.parse((await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.user)) as string).id).toBe(classmate.id);

    // … and the real owner, at home on another address, is not locked out of their own account.
    const atHome = await signInOverApi(api(victim), victim.email, victim.password);
    expect(atHome.status).toBe(200);
    expect(atHome.data.user?.id).toBe(victim.id);
    // The session they already had kept working throughout.
    expect((await api(victim).get('/auth/me')).status).toBe(200);
  });

  test('a successful sign-in clears the count: mistyping now and then never adds up to a lock-out', async ({ createUser, api }) => {
    const student = await createUser();
    const address = `10.202.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}`;
    const client = api({ ...student, clientAddress: address });

    // Three rounds of "nine wrong, then right": 27 failures in all, never 10 in a row.
    for (let round = 1; round <= 3; round += 1) {
      for (let slip = 1; slip <= 9; slip += 1) {
        expect((await signInOverApi(client, student.email, `${student.password}-typo`)).status, `round ${round}, slip ${slip}`).toBe(400);
      }
      expect((await signInOverApi(client, student.email, student.password)).status, `round ${round}`).toBe(200);
    }

    // Ten wrong in a row is where it stops: the tenth failure is still "wrong password", the next request is refused.
    for (let slip = 1; slip <= 10; slip += 1) {
      expect((await signInOverApi(client, student.email, `${student.password}-typo`)).status, `slip ${slip}`).toBe(400);
    }
    const stopped = await signInOverApi(client, student.email, `${student.password}-typo`);
    expect(stopped.status).toBe(429);
    expect(stopped.data.error?.code).toBe('RATE_LIMITED');
    expect(Number(stopped.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(stopped.data.error?.retryAfter).toBeGreaterThan(0);
    // Another address is unaffected.
    expect((await signInOverApi(api(student), student.email, student.password)).status).toBe(200);
  });
});

test.describe('forgotten password', () => {
  /** The link the server "e-mailed" (the e-mail provider of this stack prints messages to the server log). */
  async function mailedResetLink(stack: { apiUrl: string; webUrl: string }, token: string): Promise<string> {
    const port = new URL(stack.apiUrl).port;
    const log = path.resolve(process.cwd(), '.e2e', 'logs', `server-${port}.log`);
    const link = `${stack.webUrl}/auth/reset-password?token=${token}`;
    await expect
      .poll(() => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').includes(link) : false), { message: `the reset e-mail with ${link} is in ${log}` })
      .toBe(true);
    return link;
  }

  test('the whole way: ask for a link, open it, choose a new password, sign in with it; the link works once and the old password is dead', async ({
    page,
    user,
    api,
    db,
    stack,
    guard,
  }) => {
    // The used link and the old password are refused with 400; the session that was ended with 401.
    guard.allow('status of 400', 'status of 401');
    const client = api(user);
    const newPassword = generatePassword();
    expect((await client.get('/auth/me')).status).toBe(200);

    // ── ask ──
    await page.goto('/auth/login');
    await page.getByRole('link', { name: 'Forgot password?' }).click();
    await expect(page).toHaveURL(/\/auth\/forgot-password$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Reset Password' })).toBeVisible();
    await page.locator('#email').fill(user.email);
    const asked = page.waitForResponse((response) => response.url().endsWith('/api/auth/forget-password'));
    await page.getByRole('button', { name: 'Send Reset Link' }).click();
    expect((await asked).status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1, name: 'Check Your Email' })).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    await expect(page.locator(TOASTS).filter({ hasText: /error|fail/i })).toHaveCount(0);

    // ── the e-mail ──
    const stored = await db.query<{ identifier: string }>("SELECT identifier FROM verification WHERE value = $1 AND identifier LIKE 'reset-password:%'", [user.id]);
    expect(stored).toHaveLength(1);
    const token = stored[0].identifier.slice('reset-password:'.length);
    expect(token.length).toBeGreaterThanOrEqual(20);
    const link = await mailedResetLink(stack, token);
    // Asking did not change anything yet: the old password and session still work.
    expect((await signInOverApi(client, user.email, user.password)).status).toBe(200);
    expect((await client.get('/auth/me')).status).toBe(200);

    // ── open the link, choose a new password ──
    await page.goto(link);
    await expect(page).toHaveURL(/\/auth\/reset-password\?token=/);
    await expect(page.locator('#password')).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    // Two different passwords are caught on the page.
    await page.locator('#password').fill(newPassword);
    await page.locator('#confirmPassword').fill(`${newPassword}x`);
    await page.getByRole('button', { name: 'Reset Password' }).click();
    await expect(page.getByText(/do(n't| not) match/i).first()).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/reset-password\?token=/);

    await page.locator('#confirmPassword').fill(newPassword);
    const done = page.waitForResponse((response) => response.url().endsWith('/api/auth/reset-password'));
    await page.getByRole('button', { name: 'Reset Password' }).click();
    expect((await done).status()).toBe(200);
    await expect(page.locator(TOASTS).filter({ hasText: 'Password reset successfully! Please login with your new password.' })).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-form')).toBeVisible();

    // ── the server: every earlier session is ended, the old password is dead, the link is used up ──
    expect((await client.get('/auth/me')).status).toBe(401);
    expect(await db.query("SELECT 1 FROM verification WHERE value = $1 AND identifier LIKE 'reset-password:%'", [user.id])).toEqual([]);
    expect((await signInOverApi(client, user.email, user.password)).status).toBe(400);

    // ── sign in with the new password ──
    await submitSignIn(page, user.email, user.password);
    await expect(page.getByText('Invalid email or password').first()).toBeVisible();
    await submitSignIn(page, user.email, newPassword);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await waitForSynced(page);
    await signOut(page);

    // ── the same link a second time: refused with a readable message, and nothing changes ──
    const another = generatePassword();
    await page.goto(link);
    await page.locator('#password').fill(another);
    await page.locator('#confirmPassword').fill(another);
    const again = page.waitForResponse((response) => response.url().endsWith('/api/auth/reset-password'));
    await page.getByRole('button', { name: 'Reset Password' }).click();
    expect((await again).status()).toBe(400);
    const refusal = page.locator(TOASTS).last();
    await expect(refusal).toBeVisible();
    await expect(refusal).toHaveText(/invalid|expired|already|again/i);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect((await signInOverApi(client, user.email, another)).status).toBe(400);
    expect((await signInOverApi(client, user.email, newPassword)).status).toBe(200);
  });

  test('the pages never show an error: unknown address, empty and malformed input, a link without a token, a made-up token', async ({ page, db, guard }) => {
    // A made-up token is refused with 400.
    guard.allow('status of 400');
    const nobody = newAddress('nobody');

    // An address nobody has an account for gets the same answer as a real one (no hint either way).
    await page.goto('/auth/forgot-password');
    await expect(page.getByRole('heading', { level: 1, name: 'Reset Password' })).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    // Empty and malformed input is caught before anything is sent.
    let requests = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/auth/forget-password')) requests += 1;
    });
    await page.getByRole('button', { name: 'Send Reset Link' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Reset Password' })).toBeVisible();
    await page.locator('#email').fill('not-an-address');
    await page.getByRole('button', { name: 'Send Reset Link' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Reset Password' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Check Your Email' })).toHaveCount(0);
    expect(requests).toBe(0);

    await page.locator('#email').fill(nobody);
    const asked = page.waitForResponse((response) => response.url().endsWith('/api/auth/forget-password'));
    await page.getByRole('button', { name: 'Send Reset Link' }).click();
    expect((await asked).status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1, name: 'Check Your Email' })).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect(await userRows(db, nobody)).toEqual([]);
    // There is a way back to Sign-in from here.
    await page.getByRole('link', { name: /sign in|login|log in/i }).first().click();
    await expect(page.getByTestId('login-form')).toBeVisible();

    // The reset page without a token explains itself and returns to Sign-in.
    await page.goto('/auth/reset-password');
    await expect(page.locator(TOASTS).filter({ hasText: 'Invalid or missing reset token' })).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/login$/);
    await expect(page.getByText('An error occurred')).toHaveCount(0);

    // A made-up token: the page renders, and submitting it gives a readable refusal.
    const password = generatePassword();
    await page.goto(`/auth/reset-password?token=${crypto.randomBytes(18).toString('base64url')}`);
    await expect(page.locator('#password')).toBeVisible();
    await page.locator('#password').fill(password);
    await page.locator('#confirmPassword').fill(password);
    const refused = page.waitForResponse((response) => response.url().endsWith('/api/auth/reset-password'));
    await page.getByRole('button', { name: 'Reset Password' }).click();
    expect((await refused).status()).toBe(400);
    const refusal = page.locator(TOASTS).last();
    await expect(refusal).toBeVisible();
    await expect(refusal).toHaveText(/invalid|expired|again/i);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
  });
});

test.describe('debug and test endpoints', () => {
  test('are gone or locked: signed out they answer 401, 403 or 404; signed in as a student they never return anybody else\'s data', async ({ user, createUser, api, db, stack }) => {
    // Another student, with things that must never show up in an answer to somebody else.
    const other = await createUser({ name: `Private Person ${crypto.randomBytes(4).toString('hex')}` });
    const secretDeck = `Secret deck ${crypto.randomBytes(6).toString('hex')}`;
    await api(other).seedDeck({ name: secretDeck, cards: [{ question: 'secret question', answer: 'secret answer' }] });
    const forbidden = [other.email, other.id, other.name, secretDeck, other.token];
    const leaks = (text: string): string[] => forbidden.filter((value) => text.includes(value));

    const client = api(user);
    const paths = [
      // left-overs a developer might have mounted
      '/api/test',
      '/api/test/users',
      '/api/test/test-openrouter',
      '/api/test/test-model-switch',
      '/api/debug',
      '/api/debug/users',
      '/api/debug/sessions',
      '/api/debug/env',
      '/api/dev',
      '/api/dev/users',
      '/api/internal',
      '/api/internal/users',
      '/api/seed',
      '/api/reset-db',
      '/api/env',
      '/api/config',
      '/api/users',
      '/api/user/all',
      '/api/user/list',
      '/api/sessions',
      '/api/auth/debug',
      '/api/auth/list-users',
      '/api/auth/admin/list-users',
      '/api/auth/list-sessions',
      '/api/auth/test',
      '/api/metrics',
      '/api/docs',
      '/api/swagger',
      '/api/graphql',
      '/api/chat/cache/stats',
      '/api/chat/debug',
      '/api/chat/test',
      '/api/pdf/test',
      '/api/charts/test/bar',
      '/api/share/test-create',
      '/api/files/test',
      '/api/flashcards/test',
      '/api/flashcards/debug',
      '/api/quiz/test',
      '/api/sync/debug',
      '/api/notifications/test',
      '/api/subscription/test',
      '/api/subscription/debug',
      // the admin area
      '/api/admin',
      '/api/admin/users',
      '/api/admin/users/search?q=example.com',
      '/api/admin/stats',
      '/api/admin/models',
      '/api/admin/models/test',
      '/api/admin/settings',
      '/api/admin/rate-limits',
      '/api/admin/debug',
      // outside /api
      '/debug',
      '/test',
      '/admin',
      '/metrics',
      '/env',
      '/.env',
      '/server-status',
      '/graphql',
      '/swagger',
      '/api-docs',
    ];
    const url = (route: string) => `${stack.apiUrl}${route}`;

    // ── signed out: nothing answers ──
    for (const route of paths) {
      for (const method of ['GET', 'POST'] as const) {
        const response = await client.request(method, url(route), { token: null, ...(method === 'POST' ? { body: {} } : {}) });
        const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
        expect([401, 403, 404], `${method} ${route} signed out answered ${response.status}: ${text.slice(0, 200)}`).toContain(response.status);
        expect(leaks(text), `${method} ${route} signed out`).toEqual([]);
        expect(text, `${method} ${route} signed out`).not.toMatch(/DATABASE_URL|BETTER_AUTH_SECRET|postgres(ql)?:\/\//);
      }
    }

    // ── signed in as an ordinary student: reading any of them never shows another student's data,
    //    and the admin area stays shut ──
    const open: string[] = [];
    for (const route of paths) {
      const response = await client.request('GET', url(route));
      const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      expect(response.status, `GET ${route} as a student`).toBeLessThan(500);
      expect(leaks(text), `GET ${route} as a student`).toEqual([]);
      expect(text, `GET ${route} as a student`).not.toMatch(/DATABASE_URL|BETTER_AUTH_SECRET|postgres(ql)?:\/\//);
      if (route.startsWith('/api/admin') || route === '/admin') expect([403, 404], `GET ${route} as a student`).toContain(response.status);
      if (response.status === 200) open.push(route);
    }
    // None of them answers a signed-in student.
    expect(open.sort()).toEqual([]);

    // Asking for another student's things directly is refused as well.
    const otherDeck = (await api(other).decks())[0];
    expect((await client.get(`/flashcards/decks/${otherDeck.id}`)).status).toBeGreaterThanOrEqual(400);
    const mine = await client.pull();
    expect(leaks(JSON.stringify(mine))).toEqual([]);
    // Nothing above changed anybody's role.
    expect(await db.query(`SELECT 1 FROM "user" WHERE role = 'admin'`)).toEqual([]);
  });
});
