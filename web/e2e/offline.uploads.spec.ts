import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page, Request } from '@playwright/test';
import {
  test,
  expect as baseExpect,
  goOffline,
  goOnline,
  readLocalStore,
  waitForServiceWorker,
  waitForSynced,
  type Db,
  type StackInfo,
  type TestUser,
} from './support/fixtures';

// The machine is shared with other suites and builds: every step waits for a
// real condition, with room for a slow moment. Nothing here measures speed.
test.describe.configure({ timeout: 240_000 });
const expect = baseExpect.configure({ timeout: 30_000 });

// ───────────────────────────── helpers ─────────────────────────────

interface TextFile {
  name: string;
  text: string;
}

const asUpload = (file: TextFile) => ({ name: file.name, mimeType: 'text/plain', buffer: Buffer.from(file.text, 'utf8') });

/** Every toast the app shows in this browser context from now on, in order (they vanish after a few seconds). */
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

/** Chooses files in the Files upload dialog and confirms, as a student does. */
async function chooseFiles(page: Page, files: TextFile[], options: { offline?: boolean } = {}): Promise<void> {
  await page.getByTestId('files-upload-button').click();
  const dialog = page.getByTestId('file-upload-modal');
  await expect(dialog).toBeVisible();
  // The dialog says up front what will happen to the files.
  await expect(dialog.getByTestId('file-upload-offline-note')).toHaveCount(options.offline ? 1 : 0);
  await dialog.getByTestId('file-upload-input').setInputFiles(files.map(asUpload));
  for (const file of files) await expect(dialog.getByText(file.name, { exact: true })).toBeVisible();
  await dialog.getByTestId('file-upload-submit').click();
  await expect(dialog).toHaveCount(0);
}

const queued = (page: Page, name?: string) => (name ? page.getByTestId('queued-upload').filter({ hasText: name }) : page.getByTestId('queued-upload'));
const listed = (page: Page, name?: string) => (name ? page.getByTestId('file-item').filter({ hasText: name }) : page.getByTestId('file-item'));

interface FileRow {
  id: string;
  name: string;
  size: number;
  type: string;
  path: string;
  processing_status: string;
  processing_error: string | null;
}

async function fileRows(db: Db, user: TestUser): Promise<FileRow[]> {
  return db.query<FileRow>(
    'SELECT id, name, size::int AS size, type, path, processing_status, processing_error FROM files WHERE user_id = $1::uuid ORDER BY name',
    [user.id],
  );
}

/** The stored object behind a file row, read from the server's storage directory. */
function storedText(stack: StackInfo, row: FileRow): string | null {
  const location = path.join(stack.storageDir, row.path);
  return fs.existsSync(location) ? fs.readFileSync(location, 'utf8') : null;
}

interface QueuedRecord {
  id: string;
  name: string;
  status: string;
  error?: string;
}

/** The upload queue as stored on the device for one student. */
async function queueOnDevice(page: Page, userId?: string): Promise<Array<Pick<QueuedRecord, 'name' | 'status'>>> {
  const records = (await readLocalStore<QueuedRecord>(page, 'uploads', userId)) ?? [];
  return records.map(({ name, status }) => ({ name, status })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Upload requests leaving this browser, with the key that makes a retry safe. */
function watchUploads(context: BrowserContext, stack: StackInfo): Array<{ key: string | null }> {
  const seen: Array<{ key: string | null }> = [];
  context.on('request', (request: Request) => {
    if (request.method() === 'POST' && request.url() === `${stack.apiBase}/files/upload`) seen.push({ key: request.headers()['idempotency-key'] ?? null });
  });
  return seen;
}

async function signOut(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Logout' }).click();
  await page.getByRole('button', { name: 'Logout' }).last().click();
  await expect(page).toHaveURL(/\/auth\/login$/);
  await expect(page.getByTestId('login-form')).toBeVisible();
}

async function signInThroughForm(page: Page, user: TestUser): Promise<void> {
  await expect(page.getByTestId('login-form')).toBeVisible();
  await page.getByTestId('login-email').fill(user.email);
  await page.getByTestId('login-password').fill(user.password);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('save-status')).toBeVisible();
  await waitForSynced(page);
}

const NOTES: TextFile = { name: 'biology-notes.txt', text: 'Mitochondria release energy from glucose.\nRibosomes build proteins.\n' };
const ESSAY: TextFile = { name: 'history-essay.txt', text: 'The printing press spread ideas across Europe within decades.\n' };

// ───────────────────────────── specs ─────────────────────────────

test.describe('uploading files without a connection', () => {
  test('files chosen offline wait on the device, survive an offline reload and upload by themselves once online', async ({ page, context, user, db, signInAs, stack }) => {
    const toasts = await recordToasts(context);
    const uploads = watchUploads(context, stack);

    await signInAs(page, user, { route: '/files' });
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await waitForServiceWorker(page);
    await goOffline(context);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');

    await chooseFiles(page, [NOTES, ESSAY], { offline: true });

    const expectWaiting = async () => {
      await expect(queued(page)).toHaveCount(2);
      for (const file of [NOTES, ESSAY]) {
        await expect(queued(page, file.name)).toHaveAttribute('data-status', 'waiting');
        await expect(queued(page, file.name).getByTestId('queued-upload-status')).toContainText('Waiting to upload');
      }
    };
    await expectWaiting();
    expect(await queueOnDevice(page)).toEqual([
      { name: NOTES.name, status: 'waiting' },
      { name: ESSAY.name, status: 'waiting' },
    ]);
    expect(toasts).toEqual(["2 files saved on this device — they will upload when you're back online"]);

    // Still waiting after the page is loaded again with no connection.
    const response = await page.reload();
    expect(response?.fromServiceWorker()).toBe(true);
    await expect(page.getByTestId('files-page')).toBeVisible();
    await expectWaiting();
    expect(uploads, 'nothing was sent while offline').toEqual([]);
    expect(await fileRows(db, user)).toEqual([]);

    // ── the connection returns; the student touches nothing ──
    await goOnline(context);
    await expect(queued(page)).toHaveCount(0);
    await expect(listed(page)).toHaveCount(2);
    await expect(listed(page, NOTES.name)).toBeVisible();
    await expect(listed(page, ESSAY.name)).toBeVisible();
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toContainText('All changes saved');
    expect(await queueOnDevice(page)).toEqual([]);

    // The server has exactly these two files, bytes included.
    const rows = await fileRows(db, user);
    expect(rows.map(({ name, size, type }) => ({ name, size, type }))).toEqual([
      { name: NOTES.name, size: Buffer.byteLength(NOTES.text), type: 'text/plain' },
      { name: ESSAY.name, size: Buffer.byteLength(ESSAY.text), type: 'text/plain' },
    ]);
    expect(storedText(stack, rows[0])).toBe(NOTES.text);
    expect(storedText(stack, rows[1])).toBe(ESSAY.text);
    // One request per file, each with its own key.
    expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map((upload) => upload.key)).size).toBe(2);
    expect(uploads.every((upload) => typeof upload.key === 'string' && upload.key.length > 0)).toBe(true);
    expect(toasts.filter((text) => /fail|error|couldn/i.test(text))).toEqual([]);

    // And they are still there, once each, after a reload.
    await page.reload();
    await expect(listed(page)).toHaveCount(2);
    await expect(queued(page)).toHaveCount(0);
    expect(await fileRows(db, user)).toHaveLength(2);
  });

  test('a connection that drops in the middle of an upload: retried by itself, and the file exists exactly once', async ({ page, context, user, db, signInAs, stack, guard }) => {
    // The two dropped connections below are the point of the test.
    guard.allow('net::ERR_', 'Failed to load resource');
    await signInAs(page, user, { route: '/files' });
    await expect(page.getByTestId('files-empty')).toBeVisible();

    const attempts: Array<{ key: string | null; outcome: string }> = [];
    await context.route(`${stack.apiBase}/files/upload`, async (route) => {
      const key = route.request().headers()['idempotency-key'] ?? null;
      const earlier = attempts.filter((attempt) => attempt.key === key).length;
      if (attempts.length === 0) {
        // First file, first try: the connection dies before the server hears anything.
        attempts.push({ key, outcome: 'dropped before the server' });
        await route.abort('connectionreset');
        return;
      }
      if (earlier === 0) {
        // Second file, first try: the server stores it, the answer is lost on the way back.
        attempts.push({ key, outcome: 'stored, reply lost' });
        await route.fetch().catch(() => null);
        await route.abort('connectionreset');
        return;
      }
      attempts.push({ key, outcome: 'sent again' });
      await route.continue();
    });

    await chooseFiles(page, [NOTES]);
    await expect(listed(page, NOTES.name)).toBeVisible();
    await expect(queued(page)).toHaveCount(0);

    await chooseFiles(page, [ESSAY]);
    await expect(listed(page, ESSAY.name)).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    await expect(listed(page)).toHaveCount(2);
    await waitForSynced(page);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');

    // Each file was tried twice, the second time with the same key.
    expect(attempts.map((attempt) => attempt.outcome)).toEqual(['dropped before the server', 'sent again', 'stored, reply lost', 'sent again']);
    expect(attempts[1].key).toBe(attempts[0].key);
    expect(attempts[3].key).toBe(attempts[2].key);
    expect(attempts[2].key).not.toBe(attempts[0].key);
    expect(attempts[0].key).toBeTruthy();

    // Exactly one of each on the server — also the one whose first answer was lost.
    const rows = await fileRows(db, user);
    expect(rows.map((row) => row.name)).toEqual([NOTES.name, ESSAY.name]);
    expect(storedText(stack, rows[0])).toBe(NOTES.text);
    expect(storedText(stack, rows[1])).toBe(ESSAY.text);
    const keys = await db.query<{ idempotency_key: string; status: string }>('SELECT idempotency_key, status FROM upload_idempotency_keys WHERE user_id = $1::uuid', [user.id]);
    expect(keys.map((row) => row.status)).toEqual(['completed', 'completed']);
    expect(keys.map((row) => row.idempotency_key).sort()).toEqual([attempts[0].key, attempts[2].key].sort());
    // Nothing else is stored for this student.
    const userDirectory = path.dirname(path.join(stack.storageDir, rows[0].path));
    expect(fs.readdirSync(userDirectory)).toHaveLength(2);

    await page.reload();
    await expect(listed(page)).toHaveCount(2);
    await expect(queued(page)).toHaveCount(0);
  });

  test('a file the server refuses is shown as failed with the reason, stays until the student removes it, and never blocks the others', async ({ page, context, user, db, signInAs, stack, guard }) => {
    // The refusal is an HTTP 400 on purpose.
    guard.allow('status of 400');
    const refused: TextFile = { name: 'copied-from-a-website.txt', text: 'Notes pasted from a page:\n<script>alert(1)</script>\nend of notes\n' };
    const uploads = watchUploads(context, stack);

    await signInAs(page, user, { route: '/files' });
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await chooseFiles(page, [refused, NOTES]);

    // The good file goes through; the refused one says why.
    await expect(listed(page, NOTES.name)).toBeVisible();
    const failed = queued(page, refused.name);
    await expect(failed).toHaveAttribute('data-status', 'failed');
    await expect(failed.getByTestId('queued-upload-status')).toContainText('Failed: File contains potentially malicious content');
    await expect(failed.getByTestId('queued-upload-status')).toHaveAttribute('role', 'alert');
    await expect(queued(page)).toHaveCount(1);
    await expect(listed(page)).toHaveCount(1);
    expect(await queueOnDevice(page)).toEqual([{ name: refused.name, status: 'failed' }]);

    // It is not retried in a loop, and not dropped: a reload shows it again, with the reason.
    const sentBefore = uploads.length;
    expect(sentBefore).toBe(2);
    await page.reload();
    await expect(failed).toHaveAttribute('data-status', 'failed');
    await expect(failed.getByTestId('queued-upload-status')).toContainText('Failed: File contains potentially malicious content');
    await waitForSynced(page);
    expect(uploads.length, 'a refused file is not sent again by itself').toBe(sentBefore);

    // Retry asks the server again; the answer is the same.
    await failed.getByTestId('queued-upload-retry').click();
    await expect.poll(() => uploads.length).toBe(sentBefore + 1);
    await expect(failed).toHaveAttribute('data-status', 'failed');
    await expect(failed.getByTestId('queued-upload-status')).toContainText('Failed: File contains potentially malicious content');

    // The student removes it.
    await failed.getByTestId('queued-upload-remove').click();
    await expect(queued(page)).toHaveCount(0);
    await expect(page.getByTestId('upload-queue')).toHaveCount(0);
    expect(await queueOnDevice(page)).toEqual([]);
    await page.reload();
    await expect(listed(page)).toHaveCount(1);
    await expect(queued(page)).toHaveCount(0);

    // The server holds the good file only.
    const rows = await fileRows(db, user);
    expect(rows.map((row) => row.name)).toEqual([NOTES.name]);
    expect(storedText(stack, rows[0])).toBe(NOTES.text);
    expect(fs.readdirSync(path.dirname(path.join(stack.storageDir, rows[0].path)))).toHaveLength(1);
  });

  test('the queue belongs to the student: the next person on this browser neither sees nor uploads it; it uploads when its owner is back', async ({ page, context, user, createUser, db, signInAs, stack }) => {
    const other = await createUser({ name: 'Second Student' });
    const uploads = watchUploads(context, stack);
    const mine: TextFile = { name: 'first-students-notes.txt', text: 'These notes belong to the first student.\n' };
    const theirs: TextFile = { name: 'second-students-notes.txt', text: 'These notes belong to the second student.\n' };

    await signInAs(page, user, { route: '/files' });
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await waitForServiceWorker(page);
    await goOffline(context);
    await chooseFiles(page, [mine], { offline: true });
    await expect(queued(page, mine.name)).toHaveAttribute('data-status', 'waiting');

    // The first student signs out with the file still waiting; there is no connection.
    await signOut(page);
    await goOnline(context);

    // The second student signs in on the same browser.
    await signInThroughForm(page, other);
    await page.locator('aside').getByRole('link', { name: 'Files', exact: true }).click();
    await expect(page.getByTestId('files-page')).toBeVisible();
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    await expect(page.getByText(mine.name)).toHaveCount(0);
    await waitForSynced(page);
    expect(uploads, 'nothing of the first student was sent under the second').toEqual([]);
    expect(await queueOnDevice(page)).toEqual([]);
    expect(await queueOnDevice(page, user.id), "the first student's file is still kept for them").toEqual([{ name: mine.name, status: 'waiting' }]);

    // The second student's own upload works, and is theirs alone.
    await chooseFiles(page, [theirs]);
    await expect(listed(page, theirs.name)).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    await expect(listed(page)).toHaveCount(1);
    expect((await fileRows(db, other)).map((row) => row.name)).toEqual([theirs.name]);
    expect(await fileRows(db, user)).toEqual([]);

    // The first student comes back: the file goes up by itself, to them.
    await signOut(page);
    await signInThroughForm(page, user);
    await page.goto('/files');
    await expect(listed(page, mine.name)).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    await expect(listed(page)).toHaveCount(1);
    await expect(page.getByText(theirs.name)).toHaveCount(0);
    await waitForSynced(page);

    const firstRows = await fileRows(db, user);
    expect(firstRows.map((row) => row.name)).toEqual([mine.name]);
    expect(storedText(stack, firstRows[0])).toBe(mine.text);
    const secondRows = await fileRows(db, other);
    expect(secondRows.map((row) => row.name)).toEqual([theirs.name]);
    expect(storedText(stack, secondRows[0])).toBe(theirs.text);
    expect(uploads).toHaveLength(2);
    expect(await queueOnDevice(page)).toEqual([]);
  });
});

test.describe('uploading files with a connection', () => {
  test('a readable text file is uploaded and processed; deleting it removes it from the list, the database and storage', async ({ page, context, user, db, signInAs, stack }) => {
    const toasts = await recordToasts(context);
    const lecture: TextFile = {
      name: 'lecture-week-4.txt',
      text: ['Photosynthesis turns light, water and carbon dioxide into glucose and oxygen.', 'It happens in the chloroplasts of plant cells.', 'Chlorophyll absorbs red and blue light.', ''].join('\n'),
    };

    await signInAs(page, user, { route: '/files' });
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await chooseFiles(page, [lecture]);

    const item = listed(page, lecture.name);
    await expect(item).toBeVisible();
    await expect(queued(page)).toHaveCount(0);
    // Processing finishes by itself; the list shows it without a reload.
    await expect(item).toHaveAttribute('data-status', 'completed', { timeout: 90_000 });
    expect(toasts).toContain('1 file added — uploading now');

    const [row] = await fileRows(db, user);
    expect(row).toMatchObject({ name: lecture.name, type: 'text/plain', size: Buffer.byteLength(lecture.text), processing_status: 'completed', processing_error: null });
    expect(await fileRows(db, user)).toHaveLength(1);
    expect(storedText(stack, row)).toBe(lecture.text);
    await expect(item).toHaveAttribute('data-file-id', row.id);

    // Delete, online.
    await expect(page.getByTestId('files-offline-note')).toHaveCount(0);
    await item.getByTestId('file-menu-button').click();
    await expect(page.getByTestId('file-delete')).toBeEnabled();
    await expect(page.getByTestId('file-delete-disabled-reason')).toHaveCount(0);
    await page.getByTestId('file-delete').click();
    await expect(item).toHaveCount(0);
    await expect(page.getByTestId('files-empty')).toBeVisible();
    await expect.poll(() => toasts).toContain('File deleted successfully');

    expect(await fileRows(db, user)).toEqual([]);
    expect(await db.query('SELECT id FROM file_chunks WHERE file_id = $1::uuid', [row.id])).toEqual([]);
    expect(storedText(stack, row), 'the stored object is gone').toBeNull();
    await page.reload();
    await expect(page.getByTestId('files-empty')).toBeVisible();
    expect(toasts.filter((text) => /fail|error|couldn/i.test(text))).toEqual([]);
  });
});
