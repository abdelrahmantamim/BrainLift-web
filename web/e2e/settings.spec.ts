import type { Locator, Page } from '@playwright/test';
import { test, expect, waitForSynced } from './support/fixtures';

// Opening every main page twice in fresh tabs takes a while on a machine shared with other suites.
test.describe.configure({ timeout: 180_000 });

interface MainRoute {
  route: string;
  /** Something only that page shows once it has rendered. */
  marker: (page: Page) => Locator;
}

// Settings first: it is the page the old "An error occurred" report was about.
const MAIN_ROUTES: MainRoute[] = [
  { route: '/settings', marker: (page) => page.getByTestId('settings-page') },
  { route: '/dashboard', marker: (page) => page.getByTestId('dashboard-page') },
  { route: '/chat', marker: (page) => page.getByTestId('tutor-section') },
  { route: '/files', marker: (page) => page.getByTestId('files-page') },
  { route: '/flashcards', marker: (page) => page.getByTestId('flashcards-page') },
  { route: '/quizzes', marker: (page) => page.getByTestId('quizzes-page') },
  { route: '/profile', marker: (page) => page.getByRole('heading', { name: 'Profile Settings' }) },
  { route: '/help', marker: (page) => page.getByRole('heading', { name: 'Frequently Asked Questions' }) },
];

const ERROR_TOAST = '#_rht_toaster [role="status"]';

/** The page shows its content and nothing that reads like a failure. */
async function expectHealthy(page: Page, { route, marker }: MainRoute, when: string): Promise<void> {
  await expect(marker(page), `${route} ${when}`).toBeVisible();
  await expect(page, `${route} ${when}`).toHaveURL(new RegExp(`${route}$`));
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('An error occurred'), `${route} ${when}`).toHaveCount(0);
  await expect(page.getByText('Something went wrong'), `${route} ${when}`).toHaveCount(0);
  await expect(page.getByTestId('settings-section-error'), `${route} ${when}`).toHaveCount(0);
  await expect(page.locator(ERROR_TOAST), `${route} ${when}: no toast for simply opening a page`).toHaveCount(0);
}

/** Everything a student can read on the page right now. */
async function visibleText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText);
}

test.describe('Settings and the other main pages open cleanly', () => {
  test('every main page opens in a new tab of a signed-in browser, and again after a reload', async ({ signedInPage: page, context, stack }) => {
    test.setTimeout(180_000);
    await expect(page.getByTestId('dashboard-page')).toBeVisible();

    for (const entry of MAIN_ROUTES) {
      // A new tab: nothing of the first tab's in-memory state exists here.
      const tab = await context.newPage();
      const refused: string[] = [];
      tab.on('response', (response) => {
        if (response.url().startsWith(stack.apiUrl) && response.status() >= 400) {
          refused.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
      });

      await tab.goto(entry.route);
      await expectHealthy(tab, entry, 'in a new tab');

      await tab.reload();
      await expectHealthy(tab, entry, 'after a reload');

      expect(refused, `${entry.route}: every answer of the API was a success`).toEqual([]);
      await tab.close();
    }

    // The first tab was not disturbed by any of it.
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
  });

  test('Settings is the first page a brand-new browser opens: every section shows, none fails', async ({ user, newDevice }) => {
    // A device that has never run the app: empty cache, empty local database.
    const device = await newDevice(user, { route: '/settings' });
    const page = device.page;

    await expect(page.getByTestId('settings-page')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    for (const section of ['settings-appearance-section', 'settings-offline-section', 'settings-privacy-section', 'settings-data-section']) {
      await expect(page.getByTestId(section)).toBeVisible();
    }
    // Blocked users loaded (an empty list, not an error with a retry button).
    await expect(page.getByTestId('blocklist-empty')).toBeVisible();
    await expect(page.getByTestId('blocklist-error')).toHaveCount(0);
    await expect(page.getByTestId('settings-section-error')).toHaveCount(0);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    await expect(page.locator(ERROR_TOAST)).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId('settings-page')).toBeVisible();
    await expect(page.getByTestId('blocklist-empty')).toBeVisible();
    await expect(page.getByText('An error occurred')).toHaveCount(0);
  });
});

test.describe('what Settings contains', () => {
  test('there is no Account / Profile button section; the sections are Appearance, App & offline study, Blocked users and Data', async ({ signedInPage: page }) => {
    await page.goto('/settings');
    const settings = page.getByTestId('settings-page');
    await expect(settings).toBeVisible();
    await expect(page.getByTestId('blocklist-empty')).toBeVisible();

    const headings = await settings.getByRole('heading', { level: 2 }).allTextContents();
    expect(headings.map((heading) => heading.trim())).toEqual(['Appearance', 'App & offline study', 'Blocked users', 'Data']);

    // Nothing in Settings leads to the profile or calls itself "Account".
    await expect(settings.locator('a[href*="/profile"]')).toHaveCount(0);
    await expect(settings.getByRole('button', { name: /profile|account/i })).toHaveCount(0);
    await expect(settings.getByRole('link', { name: /profile|account/i })).toHaveCount(0);
    await expect(settings.getByRole('heading', { name: /^(account|profile)/i })).toHaveCount(0);

    // The profile is still one click away, in the navigation.
    await expect(page.locator('aside').getByRole('link', { name: 'Profile' })).toBeVisible();
  });

  test('"Add web-app shortcut" replaces "Install app" and explains the manual steps when the browser offers no prompt', async ({ signedInPage: page }) => {
    await page.goto('/settings');
    const section = page.getByTestId('settings-offline-section');
    await expect(section.getByRole('heading', { name: 'App & offline study' })).toBeVisible();

    const button = section.getByTestId('add-shortcut-button');
    await expect(button).toBeVisible();
    await expect(button).toHaveText('Add web-app shortcut');
    await expect(button).toBeEnabled();

    // Headless Chromium never fires `beforeinstallprompt`, so the manual steps are shown.
    const instructions = section.getByTestId('add-shortcut-instructions');
    await expect(instructions).toBeVisible();
    await expect(instructions).toHaveAttribute('data-platform', 'desktop-chromium');
    await expect(instructions).toContainText('In Chrome or Edge');
    await expect(instructions.getByRole('listitem')).toHaveCount(2);
    await expect(instructions).toContainText('address bar');
    await expect(instructions).toContainText('Create shortcut');
    await expect(button).toHaveAttribute('aria-describedby', 'add-shortcut-instructions');

    // Pressing the button does something a student can see: it takes them to the steps.
    await button.click();
    await expect(instructions).toBeFocused();
    await expect(section.getByTestId('add-shortcut-dismissed')).toHaveCount(0);
    await expect(page.locator(ERROR_TOAST)).toHaveCount(0);

    // The old wording is gone from the whole page, header and navigation included.
    expect(await visibleText(page)).not.toMatch(/install app/i);
    await expect(page.getByRole('button', { name: /install/i })).toHaveCount(0);
    await expect(page.getByTestId('install-app')).toHaveCount(0);
  });

  test('offline study and sync are described as automatic, with no manual sync button anywhere in Settings', async ({ signedInPage: page }) => {
    await page.goto('/settings');
    const settings = page.getByTestId('settings-page');
    const status = page.getByTestId('offline-status');
    await expect(status).toBeVisible();
    await waitForSynced(page);

    await expect(status.getByTestId('sync-automatic-note')).toHaveText(
      'Sync is automatic: every change is saved on this device first and sent to your account as soon as there is a connection.',
    );
    await expect(status).toContainText('Works offline:');
    await expect(status).toContainText('Needs a connection:');

    // Status only, and it is the real state of this device.
    await expect(status.getByTestId('sync-state')).toHaveAttribute('data-state', 'saved');
    await expect(status.getByTestId('sync-state')).toHaveText('All changes saved');
    await expect(status.getByTestId('sync-pending-changes')).toHaveText('None');
    await expect(status.getByTestId('sync-pending-uploads')).toHaveText('None');
    await expect(status.getByTestId('sync-last-synced')).not.toHaveText('Not yet on this device');

    // No control that starts a sync: not in this section, not anywhere on the page.
    await expect(status.getByRole('button')).toHaveCount(0);
    await expect(settings.getByRole('button', { name: /sync|refresh|upload now|save now/i })).toHaveCount(0);
    await expect(settings.getByRole('link', { name: /sync/i })).toHaveCount(0);
    const buttons = (await settings.getByRole('button').allTextContents()).map((text) => text.trim());
    expect(buttons).toEqual(['Add web-app shortcut', 'Block', 'Reset statistics']);
    // (The three theme choices are radio buttons, not buttons.)
    await expect(settings.getByRole('radio')).toHaveCount(3);
  });
});

test.describe('the assistant is called "Tutor" everywhere', () => {
  test('navigation, the Tutor page, Settings and Help say "Tutor" and never "AI Chat"', async ({ signedInPage: page }) => {
    const sidebar = page.locator('aside');
    const tutorLink = sidebar.getByRole('link', { name: 'Tutor', exact: true });
    await expect(tutorLink).toBeVisible();
    await expect(tutorLink).toHaveAttribute('href', '/chat');
    expect((await sidebar.getByRole('link').allTextContents()).map((text) => text.trim())).toEqual([
      'Home',
      'Tutor',
      'Files',
      'Flashcards',
      'Quizzes',
      'Profile',
      'Settings',
    ]);

    await tutorLink.click();
    await expect(page).toHaveURL(/\/chat$/);
    const tutor = page.getByTestId('tutor-section');
    await expect(tutor).toBeVisible();
    await expect(tutor.getByText('Tutor', { exact: true })).toBeVisible();
    await expect(tutor.getByRole('heading', { name: 'How can the Tutor help today?' })).toBeVisible();
    await expect(page.getByTestId('tutor-input')).toHaveAttribute('placeholder', 'Ask the Tutor...');
    await expect(tutorLink).toHaveAttribute('aria-current', 'page');

    const forbidden = /\bAI[ -]?chat\b/i;
    for (const route of ['/chat', '/dashboard', '/settings', '/help', '/files', '/profile']) {
      await page.goto(route);
      await page.waitForLoadState('networkidle');
      expect(await visibleText(page), `${route} must not say "AI Chat"`).not.toMatch(forbidden);
      expect(await page.title(), `the title of ${route}`).not.toMatch(forbidden);
      // Labels a screen reader announces and tooltips count too.
      const hidden = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[aria-label], [title], [placeholder], [alt]'))
          .map((element) => ['aria-label', 'title', 'placeholder', 'alt'].map((name) => element.getAttribute(name) ?? '').join(' '))
          .join('\n'),
      );
      expect(hidden, `labels on ${route}`).not.toMatch(forbidden);
    }

    // Settings names the feature where it explains what needs a connection.
    await page.goto('/settings');
    await expect(page.getByTestId('offline-status')).toContainText('the Tutor');
  });

  test('the phone navigation says "Tutor" too', async ({ signedInPage: page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/dashboard');
    const bottom = page.getByRole('navigation', { name: 'Main' });
    await expect(bottom).toBeVisible();
    expect((await bottom.getByRole('link').allTextContents()).map((text) => text.trim())).toEqual(['Home', 'Tutor', 'Files', 'Cards', 'Quiz']);
    await bottom.getByRole('link', { name: 'Tutor' }).click();
    await expect(page.getByTestId('tutor-section')).toBeVisible();
    expect(await visibleText(page)).not.toMatch(/\bAI[ -]?chat\b/i);
  });
});

test.describe('blocked users', () => {
  test('block a student by e-mail: listed, kept after a reload and on another device, stored on the server; unblock removes it everywhere', async ({
    signedInPage: page,
    user,
    createUser,
    newDevice,
    api,
    db,
  }) => {
    const other = await createUser({ name: 'Blake Blocked' });
    const rowsOnServer = () =>
      db.query<{ blocked_user_id: string; reason: string | null }>('SELECT blocked_user_id::text, reason FROM user_blocklist WHERE user_id = $1::uuid', [user.id]);

    await page.goto('/settings');
    const section = page.getByTestId('blocklist-section');
    await expect(section.getByTestId('blocklist-empty')).toHaveText('You haven’t blocked anyone.');
    expect(await rowsOnServer()).toEqual([]);

    // The form takes the e-mail address of the account (any letter case) and an optional private reason.
    await section.getByTestId('blocklist-email-input').fill(other.email.toUpperCase());
    await section.getByTestId('blocklist-reason-input').fill('Sends spam decks');
    await section.getByTestId('blocklist-add').click();

    const row = section.locator(`[data-testid="blocklist-row"][data-user-id="${other.id}"]`);
    await expect(row).toBeVisible();
    await expect(row).not.toHaveAttribute('data-pending', 'true');
    await expect(row).toContainText('Blake Blocked');
    await expect(row).toContainText(other.email);
    await expect(row).toContainText('Reason: Sends spam decks');
    await expect(row).toContainText(/Blocked on \w{3} \d{1,2}, \d{4}/);
    await expect(section.getByTestId('blocklist-row')).toHaveCount(1);
    await expect(section.getByTestId('blocklist-empty')).toHaveCount(0);
    await expect(page.locator(ERROR_TOAST).filter({ hasText: 'User blocked' })).toBeVisible();
    // The form is ready for the next one.
    await expect(section.getByTestId('blocklist-email-input')).toHaveValue('');
    await expect(section.getByTestId('blocklist-reason-input')).toHaveValue('');
    await expect(section.getByTestId('blocklist-form-error')).toHaveCount(0);

    // The server has exactly that row …
    expect(await rowsOnServer()).toEqual([{ blocked_user_id: other.id, reason: 'Sends spam decks' }]);
    const listed = await api(user).get<{ blockedUsers: Array<{ blockedUserId?: string; blocked_user_id?: string; email?: string }> }>('/user/blocklist');
    expect(listed.status).toBe(200);
    expect(listed.data.blockedUsers).toHaveLength(1);
    expect(listed.data.blockedUsers[0].blockedUserId ?? listed.data.blockedUsers[0].blocked_user_id).toBe(other.id);
    // … and the blocked student's own list is untouched (blocking is one-way and private).
    expect((await api(other).get<{ blockedUsers: unknown[] }>('/user/blocklist')).data.blockedUsers).toEqual([]);

    // Still there after a reload …
    await page.reload();
    await expect(row).toBeVisible();
    await expect(row).toContainText('Blake Blocked');
    await expect(section.getByTestId('blocklist-row')).toHaveCount(1);

    // … and on the student's other device.
    const second = await newDevice(user, { route: '/settings' });
    const rowOnSecond = second.page.locator(`[data-testid="blocklist-row"][data-user-id="${other.id}"]`);
    await expect(rowOnSecond).toBeVisible();
    await expect(rowOnSecond).toContainText(other.email);

    // Unblock asks first; "Cancel" changes nothing.
    await row.getByTestId('blocklist-remove').click();
    await expect(row.getByTestId('blocklist-remove-confirm')).toBeFocused();
    await row.getByTestId('blocklist-remove-cancel').click();
    await expect(row.getByTestId('blocklist-remove')).toBeVisible();
    expect(await rowsOnServer()).toHaveLength(1);

    await row.getByTestId('blocklist-remove').click();
    await row.getByTestId('blocklist-remove-confirm').click();
    await expect(row).toHaveCount(0);
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();
    await expect(page.locator(ERROR_TOAST).filter({ hasText: 'User unblocked' })).toBeVisible();
    await expect(section.getByTestId('blocklist-action-error')).toHaveCount(0);

    // Gone on the server, after a reload, and on the other device.
    await expect.poll(rowsOnServer).toEqual([]);
    expect((await api(user).get<{ blockedUsers: unknown[] }>('/user/blocklist')).data.blockedUsers).toEqual([]);
    await page.reload();
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();
    await expect(section.getByTestId('blocklist-row')).toHaveCount(0);
    await second.page.reload();
    await expect(second.page.getByTestId('blocklist-empty')).toBeVisible();
    await expect(second.page.getByTestId('blocklist-row')).toHaveCount(0);
  });

  test('an unknown address, your own address and a malformed one each get a clear message, and nothing is stored', async ({ signedInPage: page, user, db, guard }) => {
    // The server answers "no such account" with 404 and "that is you" with 400, on purpose.
    guard.allow('status of 404', 'status of 400');

    await page.goto('/settings');
    const section = page.getByTestId('blocklist-section');
    const email = section.getByTestId('blocklist-email-input');
    const add = section.getByTestId('blocklist-add');
    const error = section.getByTestId('blocklist-form-error');
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();

    // Nothing typed.
    await add.click();
    await expect(error).toHaveText('Enter the email address of the account to block.');

    // Not an address.
    await email.fill('not-an-address');
    await expect(error).toHaveCount(0);
    await add.click();
    await expect(error).toHaveText('Enter a valid email address, like name@example.com.');
    await expect(email).toHaveAttribute('aria-invalid', 'true');

    // An address nobody uses: the server says so and the page repeats it.
    const nobody = `nobody-${Date.now().toString(36)}@example.com`;
    await email.fill(nobody);
    const unknown = page.waitForResponse((response) => response.url().endsWith('/api/user/blocklist') && response.request().method() === 'POST');
    await add.click();
    expect((await unknown).status()).toBe(404);
    await expect(error).toHaveText('No account uses that email address');
    await expect(error).toHaveAttribute('role', 'alert');
    await expect(section.getByTestId('blocklist-row')).toHaveCount(0);
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();
    // What was typed is still there to correct.
    await expect(email).toHaveValue(nobody);
    await expect(add).toBeEnabled();

    // Your own address.
    await email.fill(user.email);
    const self = page.waitForResponse((response) => response.url().endsWith('/api/user/blocklist') && response.request().method() === 'POST');
    await add.click();
    expect((await self).status()).toBe(400);
    await expect(error).toHaveText('You cannot block yourself');
    await expect(section.getByTestId('blocklist-row')).toHaveCount(0);

    // None of it crashed the page, raised a second message, or left a row behind.
    await expect(page.getByTestId('settings-page')).toBeVisible();
    await expect(page.getByTestId('settings-section-error')).toHaveCount(0);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
    await expect(page.locator(ERROR_TOAST)).toHaveCount(0);
    expect(await db.query('SELECT 1 FROM user_blocklist WHERE user_id = $1::uuid', [user.id])).toEqual([]);

    // The page still works afterwards.
    await page.reload();
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();
  });

  test('blocking the same student twice is refused, on the page and by the server, and never stored twice', async ({ signedInPage: page, user, createUser, api, db, guard }) => {
    // The server refuses the duplicate with 409 Conflict.
    guard.allow('status of 409');
    const first = await createUser({ name: 'Dana Duplicate' });
    const second = await createUser({ name: 'Remy Race' });
    const countFor = async (blocked: { id: string }) =>
      (await db.query('SELECT 1 FROM user_blocklist WHERE user_id = $1::uuid AND blocked_user_id = $2::uuid', [user.id, blocked.id])).length;

    await page.goto('/settings');
    const section = page.getByTestId('blocklist-section');
    const email = section.getByTestId('blocklist-email-input');
    const add = section.getByTestId('blocklist-add');
    const error = section.getByTestId('blocklist-form-error');
    await expect(section.getByTestId('blocklist-empty')).toBeVisible();

    await email.fill(first.email);
    await add.click();
    await expect(section.locator(`[data-testid="blocklist-row"][data-user-id="${first.id}"]`)).toBeVisible();
    expect(await countFor(first)).toBe(1);

    // Again, same address in another letter case: the page already knows.
    let posts = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/user/blocklist') && request.method() === 'POST') posts += 1;
    });
    await email.fill(` ${first.email.toUpperCase()} `);
    await add.click();
    await expect(error).toHaveText('This user is already blocked.');
    expect(posts).toBe(0);
    await expect(section.getByTestId('blocklist-row')).toHaveCount(1);
    expect(await countFor(first)).toBe(1);

    // Blocked a moment ago on another device, which this page has not heard of:
    // the server refuses the duplicate and the page says why.
    const elsewhere = await api(user).post('/user/blocklist', { userEmail: second.email });
    expect(elsewhere.status).toBe(200);
    await email.fill(second.email);
    const refusal = page.waitForResponse((response) => response.url().endsWith('/api/user/blocklist') && response.request().method() === 'POST');
    await add.click();
    expect((await refusal).status()).toBe(409);
    await expect(error).toHaveText('User is already blocked');
    await expect(section.locator('[data-testid="blocklist-row"][data-pending="true"]')).toHaveCount(0);
    expect(await countFor(second)).toBe(1);
    expect((await api(user).post('/user/blocklist', { userEmail: second.email })).status).toBe(409);
    expect(await countFor(second)).toBe(1);

    // A reload shows each of them once.
    await page.reload();
    await expect(section.getByTestId('blocklist-row')).toHaveCount(2);
    await expect(section.locator(`[data-testid="blocklist-row"][data-user-id="${first.id}"]`)).toHaveCount(1);
    await expect(section.locator(`[data-testid="blocklist-row"][data-user-id="${second.id}"]`)).toHaveCount(1);
    await expect(page.getByText('An error occurred')).toHaveCount(0);
  });

  test('one student cannot read or remove another student\'s block list', async ({ user, createUser, api, db }) => {
    const blocked = await createUser();
    const stranger = await createUser();
    expect((await api(user).post('/user/blocklist', { userEmail: blocked.email })).status).toBe(200);

    // The stranger sees an empty list and cannot unblock on the owner's behalf.
    expect((await api(stranger).get<{ blockedUsers: unknown[] }>('/user/blocklist')).data.blockedUsers).toEqual([]);
    expect((await api(stranger).delete(`/user/blocklist/${blocked.id}`)).status).toBe(404);
    expect((await api(stranger).delete('/user/blocklist/not-an-id')).status).toBe(400);
    // Signed out: nothing at all.
    expect((await api(user).get('/user/blocklist', { token: null })).status).toBe(401);
    expect((await api(user).post('/user/blocklist', { userEmail: blocked.email }, { token: null })).status).toBe(401);

    expect(await db.query('SELECT 1 FROM user_blocklist WHERE user_id = $1::uuid AND blocked_user_id = $2::uuid', [user.id, blocked.id])).toHaveLength(1);
  });
});
