/**
 * What the multi-device specs (sync.multidevice, sync.conflicts,
 * signout.safety) share: driving the real editors, making a device sync now
 * and wait for it, and reading what the server holds.
 */
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { expect, readLocalStore, returnToTab, waitForSynced, type ApiClient, type SyncRecord } from './support/fixtures';

/** Browsers other than the default one, so each device has its own label in a comparison. */
export const SAFARI_ON_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
export const FIREFOX_ON_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0';
/** What `describeDevice` (web/src/sync/platform.ts) makes of the three browsers. */
export const LABELS = { chrome: 'Chrome on Windows', safari: 'Safari on Mac', firefox: 'Firefox on Linux' } as const;

export interface DeviceUnderTest {
  context: BrowserContext;
  page: Page;
}

// ───────────────────────────── syncing ─────────────────────────────

const isPull = (url: string): boolean => /\/api\/sync\/pull(\?|$)/.test(url);

/**
 * The student looks at the tab again and the device fetches what the other
 * devices did. Returns once a pull that was SENT after this call has been
 * stored on the device: the app runs one sync at a time, so when a second
 * pull goes out the first one's answer is already in the local database.
 */
export async function syncNow(page: Page): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    const sent = page.waitForRequest((request) => isPull(request.url()), { timeout: 20_000 });
    await returnToTab(page);
    const request = await sent;
    const response = await request.response();
    expect(response?.status(), 'the device could fetch changes').toBe(200);
  }
  await waitForSynced(page);
}

/** Changes made on this device that the server has not confirmed yet. */
export async function unsentOps(page: Page, userId?: string): Promise<Array<Record<string, unknown>>> {
  const outbox = (await readLocalStore<{ acked?: boolean; op: Record<string, unknown> }>(page, 'outbox', userId)) ?? [];
  return outbox.filter((entry) => entry.acked !== true).map((entry) => entry.op);
}

/** Waits until this device holds exactly `count` unsent changes (they are on its disk). */
export async function expectUnsent(page: Page, count: number, userId?: string): Promise<void> {
  await expect
    .poll(async () => (await unsentOps(page, userId)).length, { message: `the device holds ${count} unsent change(s)` })
    .toBe(count);
}

// ───────────────────────────── the server's view ─────────────────────────────

export async function serverItem(client: ApiClient, entity: SyncRecord['entity'], id: string): Promise<SyncRecord> {
  const found = (await client.pull()).changes.find((change) => change.entity === entity && change.id === id);
  if (!found) throw new Error(`The server has no ${entity} ${id}`);
  return found;
}

export interface WireCopy {
  id?: string;
  deviceId: string | null;
  deviceLabel: string | null;
  at: string;
  deleted: boolean;
  data: Record<string, unknown>;
}

export interface WireConflict {
  id: string;
  entity: 'deck' | 'card' | 'quiz';
  entityId: string;
  deckId: string | null;
  reason: string;
  fields: string[];
  current: WireCopy;
  candidates: Array<WireCopy & { id: string }>;
}

export async function serverConflicts(client: ApiClient): Promise<WireConflict[]> {
  return (await client.pull()).conflicts as unknown as WireConflict[];
}

export interface WireHistoryEntry {
  id: string;
  entity: 'deck' | 'card' | 'quiz';
  entityId: string;
  section: string;
  reason: 'conflict_unchosen' | 'conflict_replaced' | 'deleted';
  deviceLabel: string | null;
  at: string;
  data: Record<string, unknown>;
}

export async function serverHistory(client: ApiClient, section: 'flashcards' | 'quizzes'): Promise<WireHistoryEntry[]> {
  const response = await client.get<{ entries: WireHistoryEntry[] }>(`/sync/history?section=${section}`);
  expect(response.status, 'GET /sync/history').toBe(200);
  return response.data.entries;
}

// ───────────────────────────── the deck editor ─────────────────────────────

export const editRow = (page: Page, cardId: string): Locator => page.locator(`[data-testid="edit-row"][data-card-id="${cardId}"]`);

/** Opens a deck's editor and waits until its cards are on screen. */
export async function openDeckEditor(page: Page, deckId: string): Promise<void> {
  await page.goto(`/flashcards/${deckId}/edit`);
  await expect(page.locator(`[data-testid="deck-edit-page"][data-deck-id="${deckId}"]`)).toBeVisible();
}

/** The editor has written everything on screen to the device. */
export async function expectEditorSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
}

/** Types a card's question or answer and leaves the field, as a student does. */
export async function typeInCard(page: Page, cardId: string, field: 'question' | 'answer', text: string): Promise<void> {
  const input = editRow(page, cardId).getByTestId(field === 'question' ? 'card-question-input' : 'card-answer-input');
  await input.fill(text);
  await input.blur();
  await expectEditorSaved(page);
}

export async function renameDeckInEditor(page: Page, name: string): Promise<void> {
  const input = page.getByTestId('deck-name-input');
  await input.fill(name);
  await input.blur();
  await expectEditorSaved(page);
}

export async function addDeckTag(page: Page, tag: string): Promise<void> {
  const input = page.getByTestId('deck-tags-input');
  await input.fill(tag);
  await input.press('Enter');
  await expect(page.getByTestId('deck-tags-input-chip').filter({ hasText: tag })).toBeVisible();
  await expectEditorSaved(page);
}

/** Adds a card at the end of the deck and returns its id. */
export async function addCardInEditor(page: Page, question: string, answer: string): Promise<string> {
  const before = await page.getByTestId('edit-row').count();
  await page.getByTestId('edit-add-end').click();
  await expect(page.getByTestId('edit-row')).toHaveCount(before + 1);
  const row = page.getByTestId('edit-row').last();
  const cardId = await row.getAttribute('data-card-id');
  if (!cardId) throw new Error('The new card row has no id');
  await typeInCard(page, cardId, 'question', question);
  await typeInCard(page, cardId, 'answer', answer);
  return cardId;
}

/** The ids of the cards in the editor, in the order shown. */
export async function editorOrder(page: Page): Promise<string[]> {
  return page.getByTestId('edit-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-card-id') ?? ''));
}

/** Question and answer of every card in the editor, in the order shown. */
export async function editorCards(page: Page): Promise<Array<{ id: string; question: string; answer: string }>> {
  return page.getByTestId('edit-row').evaluateAll((rows) =>
    rows.map((row) => ({
      id: row.getAttribute('data-card-id') ?? '',
      question: (row.querySelector('[data-testid="card-question-input"]') as HTMLTextAreaElement | null)?.value ?? '',
      answer: (row.querySelector('[data-testid="card-answer-input"]') as HTMLTextAreaElement | null)?.value ?? '',
    })),
  );
}

// ───────────────────────────── the quiz editor ─────────────────────────────

export async function openQuizEditor(page: Page, quizId: string): Promise<void> {
  await page.goto(`/quiz/${quizId}/edit`);
  await expect(page.locator(`[data-testid="quiz-edit-page"][data-quiz-id="${quizId}"]`)).toBeVisible();
}

/** Types into a field of the quiz editor and leaves it; waits until it is on the device. */
export async function typeInQuizField(page: Page, input: Locator, text: string): Promise<void> {
  await input.fill(text);
  await input.blur();
  await expectEditorSaved(page);
}

// ───────────────────────────── where conflicts may and may not show ─────────────────────────────

/** The section banner with its count, e.g. "1 to review". */
export async function expectToReview(page: Page, count: number): Promise<void> {
  const banner = page.getByTestId('conflict-banner');
  await expect(banner).toBeVisible();
  await expect(banner.getByTestId('conflict-count')).toHaveText(`${count} to review`);
}

/** The header says only where saving stands: no prompt, no count, nothing to review. */
export async function expectCleanHeader(page: Page): Promise<void> {
  const header = page.locator('header').filter({ has: page.getByTestId('save-status') });
  await expect(header).toHaveCount(1);
  const status = header.getByTestId('save-status');
  await expect(status).toHaveAttribute('data-state', 'saved');
  await expect(status).toHaveText('All changes saved');
  await expect(header.getByTestId('conflict-banner')).toHaveCount(0);
  await expect(header).not.toContainText(/review|conflict/i);
}

/** No conflict prompt of any kind on the page that is open. */
export async function expectNoConflictPrompt(page: Page): Promise<void> {
  await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
  await expect(page.getByTestId('conflict-dialog')).toHaveCount(0);
  await expect(page.getByText(/\bto review\b/i)).toHaveCount(0);
}
