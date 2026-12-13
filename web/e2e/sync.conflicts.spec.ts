import type { Locator, Page } from '@playwright/test';
import {
  test,
  expect,
  crashAndReopen,
  goOffline,
  goOnline,
  readLocalStore,
  waitForServiceWorker,
  waitForSynced,
  type ApiClient,
  type Device,
  type NewDeviceOptions,
  type TestUser,
} from './support/fixtures';
import {
  FIREFOX_ON_LINUX,
  LABELS,
  SAFARI_ON_MAC,
  addCardInEditor,
  editRow,
  editorCards,
  expectCleanHeader,
  expectEditorSaved,
  expectNoConflictPrompt,
  expectToReview,
  expectUnsent,
  openDeckEditor,
  openQuizEditor,
  renameDeckInEditor,
  serverConflicts,
  serverHistory,
  serverItem,
  syncNow,
  typeInCard,
  typeInQuizField,
  unsentOps,
  type DeviceUnderTest,
} from './sync.helpers';

type NewDevice = (user: TestUser, options?: NewDeviceOptions) => Promise<Device>;

const TEXT = {
  original: 'Adenosine triphosphate',
  a: 'ATP — written on the laptop',
  b: 'ATP — written on the tablet',
  c: 'ATP — written on the phone',
};

const deckCard = (page: Page, deckId: string): Locator => page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
const quizCard = (page: Page, quizId: string): Locator => page.locator(`[data-testid="quiz-card"][data-quiz-id="${quizId}"]`);
const questionRow = (page: Page, questionId: string): Locator => page.locator(`[data-testid="edit-row"][data-question-id="${questionId}"]`);

/**
 * The devices lose their connection, each makes its change, and they come
 * back one after another in the order given (default: the order listed) —
 * so the first one's change is on the server before the next one's arrives.
 */
async function whileApart(
  devices: DeviceUnderTest[],
  change: (device: DeviceUnderTest, index: number) => Promise<void>,
  reconnectOrder: DeviceUnderTest[] = devices,
): Promise<void> {
  for (const device of devices) await goOffline(device.context);
  for (const [index, device] of devices.entries()) {
    await change(device, index);
    expect((await unsentOps(device.page)).length, 'the change is waiting on the device').toBeGreaterThan(0);
  }
  for (const device of reconnectOrder) {
    await goOnline(device.context);
    await waitForSynced(device.page);
  }
}

interface AnswerConflict {
  deck: { id: string; name: string; cardIds: string[] };
  cardId: string;
  devices: DeviceUnderTest[];
  client: ApiClient;
}

/**
 * Two or three devices of one student, apart from each other, each rewrite
 * the answer of the same card (TEXT.a on the first, TEXT.b on the second,
 * TEXT.c on the third). They come back online in that order: the first edit
 * is the live card, the others become copies to review.
 */
async function devicesRewriteTheSameAnswer(
  page: Page,
  user: TestUser,
  api: (user: TestUser) => ApiClient,
  newDevice: NewDevice,
  count: 2 | 3,
): Promise<AnswerConflict> {
  const client = api(user);
  const deck = await client.seedDeck({
    name: 'Cell energy',
    cards: [
      { question: 'What does ATP stand for?', answer: TEXT.original },
      { question: 'Where is ATP made?', answer: 'Mostly in the mitochondria' },
    ],
  });
  const cardId = deck.cardIds[0];

  const devices: DeviceUnderTest[] = [{ context: page.context(), page }];
  devices.push(await newDevice(user, { contextOptions: { userAgent: SAFARI_ON_MAC } }));
  if (count === 3) devices.push(await newDevice(user, { contextOptions: { userAgent: FIREFOX_ON_LINUX } }));
  for (const device of devices) await openDeckEditor(device.page, deck.id);

  const texts = [TEXT.a, TEXT.b, TEXT.c];
  await whileApart(devices, async (device, index) => {
    await typeInCard(device.page, cardId, 'answer', texts[index]);
    await expectUnsent(device.page, 1);
    await expect(device.page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    // Nothing has left this device yet.
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.original);
  });
  return { deck, cardId, devices, client };
}

/** Opens the comparison from the section banner on the page that is showing. */
async function openReview(page: Page): Promise<Locator> {
  await page.getByTestId('conflict-review').click();
  const dialog = page.getByTestId('conflict-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Steps through the items of the comparison until the one mentioning `text` is showing. */
async function showItem(dialog: Locator, text: string): Promise<void> {
  const item = dialog.getByTestId('conflict-item');
  for (let step = 0; step < 10; step += 1) {
    if (await item.filter({ hasText: text }).count()) return;
    await dialog.getByTestId('conflict-next').click();
  }
  throw new Error(`No item to review mentions "${text}"`);
}

/** Closes a dialog with its X button. */
async function closeDialog(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test.describe('edits that collide keep every copy and ask inside the section that owns the item', () => {
  test('three devices rewrite the same answer: "1 to review" inside Flashcards on every device, nowhere else; picking a copy settles it everywhere and the others stay in history', async ({
    signedInPage,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(180_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 3);
    const [a, b, c] = devices;

    // ── the server kept all three: one live, two to choose from ──
    const [conflict] = await serverConflicts(client);
    expect(await serverConflicts(client)).toHaveLength(1);
    expect(conflict).toMatchObject({ entity: 'card', entityId: cardId, deckId: deck.id, reason: 'edit_edit', fields: ['answer'] });
    expect(conflict.current.data.answer).toBe(TEXT.a);
    expect(conflict.candidates).toHaveLength(2);
    expect(conflict.candidates.map((candidate) => candidate.data.answer).sort()).toEqual([TEXT.b, TEXT.c].sort());
    expect(conflict.candidates.map((candidate) => candidate.deviceLabel).sort()).toEqual([LABELS.safari, LABELS.firefox].sort());
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.a);

    // ── every device: asked inside Flashcards and inside the deck, and nowhere else ──
    for (const device of [a, b, c]) {
      const { page } = device;
      await syncNow(page);

      await page.goto('/flashcards');
      await expectToReview(page, 1);
      const deckCard = page.locator(`[data-testid="deck-card"][data-deck-id="${deck.id}"]`);
      await expect(deckCard.getByTestId('deck-to-review')).toHaveText('1 to review');
      await expectCleanHeader(page);

      await openDeckEditor(page, deck.id);
      await expectToReview(page, 1);
      await expect(editRow(page, cardId).getByTestId('card-to-review')).toBeVisible();
      // Until the student chooses, the card is the copy that reached the server first.
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.a);
      await expectCleanHeader(page);

      await page.goto('/quizzes');
      await expect(page.getByTestId('quizzes-page')).toBeVisible();
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);

      await page.goto('/dashboard');
      await expect(page.getByTestId('dashboard-page')).toBeVisible();
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }

    // ── the comparison on C: every copy, labelled by device, the differing field marked ──
    await c.page.goto('/flashcards');
    await c.page.getByTestId('conflict-review').click();
    const dialog = c.page.getByTestId('conflict-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('conflict-item')).toHaveAttribute('data-entity', 'card');
    const copies = dialog.getByTestId('conflict-copy');
    await expect(copies).toHaveCount(3);

    const current = dialog.locator('[data-testid="conflict-copy"][data-copy-id="current"]');
    await expect(current.getByRole('heading')).toContainText('Current version');
    await expect(current.locator('[data-field="answer"]')).toContainText(TEXT.a);

    const fromB = copies.filter({ hasText: TEXT.b });
    await expect(fromB.getByRole('heading')).toContainText(LABELS.safari);
    const fromC = copies.filter({ hasText: TEXT.c });
    await expect(fromC.getByRole('heading')).toContainText('This device');

    for (const copy of [current, fromB, fromC]) {
      await expect(copy.locator('[data-field="answer"]')).toHaveAttribute('data-differs', 'true');
      await expect(copy.locator('[data-field="answer"]')).toContainText('Different');
      await expect(copy.locator('[data-field="question"]')).toHaveAttribute('data-differs', 'false');
      await expect(copy.locator('[data-field="question"]')).toContainText('What does ATP stand for?');
      await expect(copy.getByTestId('conflict-keep')).toHaveText('Keep this one');
    }
    await expect(dialog.getByTestId('conflict-keep-all')).toBeVisible();

    // ── C keeps B's copy ──
    await fromB.getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-resolved-note')).toContainText('The other copies are in history');
    await expect(dialog.getByTestId('conflict-done')).toBeVisible();
    await expect(c.page.getByTestId('conflict-banner')).toHaveCount(0);
    await waitForSynced(c.page);

    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.b);

    // ── the copies that were not chosen are in history, on screen and on the server ──
    await dialog.getByTestId('conflict-history-link').click();
    const history = c.page.getByTestId('history-dialog');
    await expect(history).toBeVisible();
    const entries = history.getByTestId('history-entry');
    await expect(entries).toHaveCount(2);
    await expect(entries.filter({ hasText: TEXT.a })).toHaveCount(1);
    await expect(entries.filter({ hasText: TEXT.c })).toHaveCount(1);
    await expect(entries.filter({ hasText: TEXT.a })).toContainText('Not chosen in a review');

    const kept = await serverHistory(client, 'flashcards');
    expect(kept.map((entry) => entry.data.answer).sort()).toEqual([TEXT.a, TEXT.c].sort());
    expect(kept.every((entry) => entry.reason === 'conflict_unchosen' && entry.entity === 'card' && entry.entityId === cardId)).toBe(true);

    // ── Restore brings one back as a new card; nothing is replaced ──
    const lost = entries.filter({ hasText: TEXT.c });
    await lost.getByTestId('history-restore').click();
    await expect(lost.getByTestId('history-restore')).toHaveText('Restored as a copy');
    await waitForSynced(c.page);

    const [serverDeck] = await client.decks();
    expect(serverDeck.cards).toHaveLength(3);
    expect(serverDeck.cards.find((card) => card.id === cardId)?.answer).toBe(TEXT.b);
    const restored = serverDeck.cards.filter((card) => card.answer === TEXT.c);
    expect(restored).toHaveLength(1);
    expect(restored[0].id).not.toBe(cardId);
    expect(restored[0].question).toBe('What does ATP stand for?');
    // The entry itself stays in history.
    expect(await serverHistory(client, 'flashcards')).toHaveLength(2);

    // ── the other devices follow on their next sync: no banner, the chosen text, the restored card ──
    for (const device of [a, b, c]) {
      const { page } = device;
      await openDeckEditor(page, deck.id);
      await syncNow(page);
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.b);
      await expect(editRow(page, restored[0].id).getByTestId('card-answer-input')).toHaveValue(TEXT.c);
      await expect(page.getByTestId('edit-row')).toHaveCount(3);
      await expectNoConflictPrompt(page);
      await page.goto('/flashcards');
      await expect(page.locator(`[data-testid="deck-card"][data-deck-id="${deck.id}"]`).getByTestId('deck-card-count')).toHaveText('3 cards');
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
  });

  test('three devices, "Keep all as separate copies": the card stays, every other copy becomes its own card, on every device and the server', async ({
    signedInPage,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(150_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 3);
    const [a] = devices;

    await syncNow(a.page);
    await a.page.goto('/flashcards');
    await expectToReview(a.page, 1);
    const dialog = await openReview(a.page);
    await expect(dialog.getByTestId('conflict-copy')).toHaveCount(3);
    // On the device whose copy is live, the other two are named after the devices they came from.
    await expect(dialog.getByTestId('conflict-copy').filter({ hasText: TEXT.b }).getByRole('heading')).toContainText(LABELS.safari);
    await expect(dialog.getByTestId('conflict-copy').filter({ hasText: TEXT.c }).getByRole('heading')).toContainText(LABELS.firefox);

    await dialog.getByTestId('conflict-keep-all').click();
    await expect(dialog.getByTestId('conflict-resolved-note')).toContainText('Every copy was kept as its own item');
    await expect(dialog.getByTestId('conflict-done')).toBeVisible();
    await expect(a.page.getByTestId('conflict-banner')).toHaveCount(0);
    await waitForSynced(a.page);

    expect(await serverConflicts(client)).toEqual([]);
    const [serverDeck] = await client.decks();
    expect(serverDeck.cards).toHaveLength(4);
    expect(serverDeck.cards.find((card) => card.id === cardId)?.answer).toBe(TEXT.a);
    // The copies sit next to the original, before the deck's second card.
    expect(serverDeck.cards[0].id).toBe(cardId);
    expect(serverDeck.cards.slice(1, 3).map((card) => card.answer).sort()).toEqual([TEXT.b, TEXT.c].sort());
    expect(serverDeck.cards.slice(0, 3).every((card) => card.question === 'What does ATP stand for?')).toBe(true);
    expect(serverDeck.cards[3].id).toBe(deck.cardIds[1]);
    expect(new Set(serverDeck.cards.map((card) => card.id)).size).toBe(4);

    for (const { page } of devices) {
      await openDeckEditor(page, deck.id);
      await syncNow(page);
      await expect(page.getByTestId('edit-row')).toHaveCount(4);
      await expect
        .poll(async () => (await editorCards(page)).map(({ id, answer }) => ({ id, answer })))
        .toEqual(serverDeck.cards.map(({ id, answer }) => ({ id, answer })));
      await expectNoConflictPrompt(page);
      await page.goto('/flashcards');
      await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText('4 cards');
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
    // Looking at the deck again on three devices changed nothing.
    expect((await client.decks())[0].cards.map((card) => card.answer)).toEqual(serverDeck.cards.map((card) => card.answer));
  });

  test('three devices, keeping the current version: the card stays as it is and both other copies go to history', async ({
    signedInPage,
    user,
    api,
    newDevice,
    db,
  }) => {
    test.setTimeout(150_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 3);
    const [, b] = devices;

    await syncNow(b.page);
    await b.page.goto('/flashcards');
    await expectToReview(b.page, 1);
    const dialog = await openReview(b.page);
    const current = dialog.locator('[data-testid="conflict-copy"][data-copy-id="current"]');
    await expect(current.locator('[data-field="answer"]')).toContainText(TEXT.a);
    await current.getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-resolved-note')).toContainText('The other copies are in history');
    await expect(b.page.getByTestId('conflict-banner')).toHaveCount(0);
    await waitForSynced(b.page);

    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.a);
    const kept = await serverHistory(client, 'flashcards');
    expect(kept.map((entry) => [entry.reason, entry.entityId, entry.data.answer, entry.deviceLabel]).sort()).toEqual(
      [
        ['conflict_unchosen', cardId, TEXT.b, LABELS.safari],
        ['conflict_unchosen', cardId, TEXT.c, LABELS.firefox],
      ].sort(),
    );
    expect(await db.query('SELECT status FROM sync_conflicts WHERE user_id = $1::uuid', [user.id])).toEqual([{ status: 'resolved' }]);

    await dialog.getByTestId('conflict-history-link').click();
    const entries = b.page.getByTestId('history-dialog').getByTestId('history-entry');
    await expect(entries).toHaveCount(2);
    await expect(entries.filter({ hasText: TEXT.b })).toHaveCount(1);
    await expect(entries.filter({ hasText: TEXT.c })).toContainText(LABELS.firefox);

    for (const { page } of devices) {
      await openDeckEditor(page, deck.id);
      await syncNow(page);
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.a);
      await expect(page.getByTestId('edit-row')).toHaveCount(2);
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }

    // History stays reachable later, with nothing left to review: from the
    // foot of the section, after a reload, on a device that made no choice —
    // and a copy restored from there comes back as a new card.
    const later = devices[2].page;
    await later.goto('/flashcards');
    await later.reload();
    await expect(later.getByTestId('conflict-banner')).toHaveCount(0);
    await later.getByTestId('section-history').click();
    const laterEntries = later.getByTestId('history-dialog').getByTestId('history-entry');
    await expect(laterEntries).toHaveCount(2);
    const lostCopy = laterEntries.filter({ hasText: TEXT.c });
    await lostCopy.getByTestId('history-restore').click();
    await expect(lostCopy.getByTestId('history-restore')).toHaveText('Restored as a copy');
    await waitForSynced(later);
    const [restoredDeck] = await client.decks();
    expect(restoredDeck.cards).toHaveLength(3);
    expect(restoredDeck.cards.find((card) => card.id === cardId)?.answer).toBe(TEXT.a);
    expect(restoredDeck.cards.filter((card) => card.answer === TEXT.c && card.id !== cardId)).toHaveLength(1);
    // Quizzes has its own history, and none of this is in it.
    await later.goto('/quizzes');
    await later.getByTestId('section-history').click();
    await expect(later.getByTestId('history-dialog').getByTestId('history-entry')).toHaveCount(0);
  });

  for (const first of ['edit', 'delete'] as const) {
    test(`a card edited on one device and deleted on another (the ${first} arrives first): both are kept to choose from; the edit can win or the deletion can`, async ({
      signedInPage,
      user,
      api,
      newDevice,
    }) => {
      test.setTimeout(150_000);
      const client = api(user);
      const deck = await client.seedDeck({
        name: 'Bones',
        cards: [
          { question: 'Longest bone?', answer: 'Femur' },
          { question: 'Smallest bone?', answer: 'Stapes' },
          { question: 'Number of ribs?', answer: '24' },
        ],
      });
      const [longest, smallest, ribs] = deck.cardIds;
      const editor: DeviceUnderTest = { context: signedInPage.context(), page: signedInPage };
      const deleter = await newDevice(user, { contextOptions: { userAgent: SAFARI_ON_MAC } });
      const devices = [editor, deleter];
      for (const device of devices) await openDeckEditor(device.page, deck.id);

      await whileApart(
        devices,
        async (device) => {
          if (device === editor) {
            await typeInCard(editor.page, longest, 'answer', 'Femur (thigh bone)');
            await typeInCard(editor.page, smallest, 'answer', 'Stapes (in the ear)');
          } else {
            for (const cardId of [longest, smallest]) {
              await editRow(deleter.page, cardId).getByTestId('row-remove').click();
              await expect(editRow(deleter.page, cardId)).toHaveCount(0);
            }
            await expectEditorSaved(deleter.page);
          }
          await expectUnsent(device.page, 2);
        },
        first === 'edit' ? [editor, deleter] : [deleter, editor],
      );

      // ── the server holds both intentions for both cards ──
      const conflicts = await serverConflicts(client);
      expect(conflicts.map((conflict) => conflict.entityId).sort()).toEqual([longest, smallest].sort());
      for (const conflict of conflicts) {
        expect(conflict.candidates).toHaveLength(1);
        if (first === 'edit') {
          // The card is live with the edit; "deleted on the other device" waits as a copy.
          expect(conflict).toMatchObject({ entity: 'card', reason: 'edit_delete', deckId: deck.id });
          expect(conflict.current.deleted).toBe(false);
          expect(conflict.candidates[0]).toMatchObject({ deleted: true, deviceLabel: LABELS.safari });
        } else {
          // The card is deleted; the edit waits as a copy.
          expect(conflict).toMatchObject({ entity: 'card', reason: 'delete_edit', deckId: deck.id });
          expect(conflict.current.deleted).toBe(true);
          expect(conflict.candidates[0]).toMatchObject({ deleted: false, deviceLabel: LABELS.chrome });
        }
      }
      expect((await serverItem(client, 'card', longest)).deleted).toBe(first === 'delete');
      const longestConflict = conflicts.find((conflict) => conflict.entityId === longest)!;
      const editedCopy = first === 'edit' ? longestConflict.current : longestConflict.candidates[0];
      expect(editedCopy.data.answer).toBe('Femur (thigh bone)');

      // ── both devices are asked, inside Flashcards and inside the deck ──
      for (const { page } of devices) {
        await syncNow(page);
        await page.goto('/flashcards');
        await expectToReview(page, 2);
        await expect(deckCard(page, deck.id).getByTestId('deck-to-review')).toHaveText('2 to review');
        await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText(first === 'edit' ? '3 cards' : '1 card');
        await expectCleanHeader(page);
        await openDeckEditor(page, deck.id);
        await expectToReview(page, 2);
        await page.goto('/dashboard');
        await expect(page.getByTestId('dashboard-page')).toBeVisible();
        await expectNoConflictPrompt(page);
      }

      // ── the comparison says which copy is the deletion ──
      const chooser = first === 'edit' ? editor : deleter;
      await chooser.page.goto('/flashcards');
      const dialog = await openReview(chooser.page);
      await expect(dialog.getByTestId('conflict-position')).toHaveText('1 of 2');

      await showItem(dialog, 'Longest bone?');
      await expect(dialog.getByTestId('conflict-item')).toContainText('deleted on one device and changed on another');
      const deletedCopy = dialog.locator('[data-testid="conflict-copy"][data-deleted="true"]');
      const edited = dialog.locator('[data-testid="conflict-copy"][data-deleted="false"]');
      await expect(deletedCopy).toHaveCount(1);
      await expect(edited).toHaveCount(1);
      await expect(deletedCopy).toContainText('This copy deletes the card');
      await expect(deletedCopy.getByTestId('conflict-keep')).toHaveText('Keep it deleted');
      await expect(edited.locator('[data-field="answer"]')).toContainText('Femur (thigh bone)');
      await expect(edited.getByTestId('conflict-keep')).toHaveText('Keep this one');
      if (first === 'edit') {
        await expect(deletedCopy.getByRole('heading')).toContainText(`Deleted on ${LABELS.safari}`);
        await expect(edited).toHaveAttribute('data-copy-id', 'current');
      } else {
        await expect(deletedCopy.getByRole('heading')).toContainText('Current version (deleted)');
        await expect(deletedCopy).toHaveAttribute('data-copy-id', 'current');
        await expect(edited.getByRole('heading')).toContainText(LABELS.chrome);
      }

      // "Longest bone?": the edit wins — the card is kept (or comes back) with the edit.
      await edited.getByTestId('conflict-keep').click();
      await expect(dialog.getByTestId('conflict-resolved-note')).toBeVisible();
      // "Smallest bone?": the deletion wins.
      await showItem(dialog, 'Smallest bone?');
      await expect(dialog.getByTestId('conflict-position')).toHaveCount(0);
      await dialog.locator('[data-testid="conflict-copy"][data-deleted="true"]').getByTestId('conflict-keep').click();
      await expect(dialog.getByTestId('conflict-done')).toBeVisible();
      await expect(chooser.page.getByTestId('conflict-banner')).toHaveCount(0);
      await waitForSynced(chooser.page);

      expect(await serverConflicts(client)).toEqual([]);
      const [serverDeck] = await client.decks();
      expect(serverDeck.cards.map(({ id, answer }) => ({ id, answer }))).toEqual([
        { id: longest, answer: 'Femur (thigh bone)' },
        { id: ribs, answer: '24' },
      ]);
      expect((await serverItem(client, 'card', smallest)).deleted).toBe(true);
      // The edit that lost to the deletion is not gone: it is in history, and can be restored.
      const history = await serverHistory(client, 'flashcards');
      expect(history.filter((entry) => entry.entityId === smallest).map((entry) => entry.data.answer)).toContain('Stapes (in the ear)');

      await dialog.getByTestId('conflict-history-link').click();
      const lostEdit = chooser.page.getByTestId('history-dialog').getByTestId('history-entry').filter({ hasText: 'Stapes (in the ear)' }).first();
      await expect(lostEdit).toBeVisible();
      await lostEdit.getByTestId('history-restore').click();
      await expect(lostEdit.getByTestId('history-restore')).toHaveText('Restored as a copy');
      await waitForSynced(chooser.page);
      const restored = (await client.decks())[0].cards;
      expect(restored.map((card) => card.answer).sort()).toEqual(['24', 'Femur (thigh bone)', 'Stapes (in the ear)']);

      for (const { page } of devices) {
        await openDeckEditor(page, deck.id);
        await syncNow(page);
        await expect(page.getByTestId('edit-row')).toHaveCount(3);
        await expect(editRow(page, longest).getByTestId('card-answer-input')).toHaveValue('Femur (thigh bone)');
        await expect(editRow(page, smallest)).toHaveCount(0);
        expect((await editorCards(page)).map((card) => card.answer).sort()).toEqual(['24', 'Femur (thigh bone)', 'Stapes (in the ear)']);
        await expectNoConflictPrompt(page);
        await expectCleanHeader(page);
      }
    });
  }

  for (const first of ['delete', 'edit'] as const) {
    test(`a card edited on one device while its deck is deleted on another (the ${first} arrives first): the deck is there with the edit, and the student is asked`, async ({
      signedInPage,
      user,
      api,
      newDevice,
    }) => {
      test.setTimeout(150_000);
      const client = api(user);
      const deck = await client.seedDeck({
        name: 'Rivers of Europe',
        cards: [
          { question: 'Longest river in Europe?', answer: 'Volga' },
          { question: 'River through Paris?', answer: 'Seine' },
        ],
      });
      const [volga, seine] = deck.cardIds;
      const editor: DeviceUnderTest = { context: signedInPage.context(), page: signedInPage };
      const deleter = await newDevice(user, { route: '/flashcards', contextOptions: { userAgent: SAFARI_ON_MAC } });
      const devices = [editor, deleter];
      await openDeckEditor(editor.page, deck.id);
      await expect(deckCard(deleter.page, deck.id)).toBeVisible();

      await whileApart(
        devices,
        async (device) => {
          if (device === editor) {
            await typeInCard(editor.page, volga, 'answer', 'Volga (3,530 km)');
          } else {
            await deckCard(deleter.page, deck.id).getByTestId('deck-menu').click();
            await deleter.page.getByTestId('deck-menu-delete').click();
            await deleter.page.getByTestId('delete-confirm').click();
            await expect(deckCard(deleter.page, deck.id)).toHaveCount(0);
          }
        },
        first === 'delete' ? [deleter, editor] : [editor, deleter],
      );

      // ── §5.3: the deck is live with both cards and the edit; one conflict on the deck records the deletion ──
      const conflicts = await serverConflicts(client);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({ entity: 'deck', entityId: deck.id, reason: first === 'delete' ? 'parent_deleted' : 'edit_delete' });
      expect(conflicts[0].current.deleted).toBe(false);
      expect(conflicts[0].candidates).toHaveLength(1);
      expect(conflicts[0].candidates[0]).toMatchObject({ deleted: true, deviceLabel: LABELS.safari });
      const live = async () => (await client.decks()).map((entry) => ({ id: entry.id, name: entry.name, answers: entry.cards.map((card) => card.answer) }));
      expect(await live()).toEqual([{ id: deck.id, name: 'Rivers of Europe', answers: ['Volga (3,530 km)', 'Seine'] }]);

      for (const { page } of devices) {
        await syncNow(page);
        await page.goto('/flashcards');
        await expectToReview(page, 1);
        await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText('2 cards');
        await expect(deckCard(page, deck.id).getByTestId('deck-to-review')).toHaveText('1 to review');
        await expectCleanHeader(page);
        await openDeckEditor(page, deck.id);
        await expectToReview(page, 1);
        await expect(editRow(page, volga).getByTestId('card-answer-input')).toHaveValue('Volga (3,530 km)');
        await expect(editRow(page, seine).getByTestId('card-answer-input')).toHaveValue('Seine');
        await page.goto('/quizzes');
        await expect(page.getByTestId('quizzes-page')).toBeVisible();
        await expectNoConflictPrompt(page);
      }

      if (first === 'delete') {
        // The student keeps the deck.
        await editor.page.goto('/flashcards');
        const dialog = await openReview(editor.page);
        await expect(dialog.getByTestId('conflict-item')).toHaveAttribute('data-entity', 'deck');
        await expect(dialog.getByTestId('conflict-item')).toContainText('brought back so nothing is lost');
        const deletion = dialog.locator('[data-testid="conflict-copy"][data-deleted="true"]');
        await expect(deletion.getByRole('heading')).toContainText(`Deleted on ${LABELS.safari}`);
        await dialog.locator('[data-testid="conflict-copy"][data-copy-id="current"]').getByTestId('conflict-keep').click();
        await expect(dialog.getByTestId('conflict-done')).toBeVisible();
        await waitForSynced(editor.page);

        expect(await serverConflicts(client)).toEqual([]);
        expect(await live()).toEqual([{ id: deck.id, name: 'Rivers of Europe', answers: ['Volga (3,530 km)', 'Seine'] }]);
        for (const { page } of devices) {
          await page.goto('/flashcards');
          await syncNow(page);
          await expect(deckCard(page, deck.id).getByTestId('deck-card-count')).toHaveText('2 cards');
          await expectNoConflictPrompt(page);
          await expectCleanHeader(page);
        }
      } else {
        // The student confirms the deletion on the device that asked for it; the deck, with the other device's edit, stays recoverable.
        await deleter.page.goto('/flashcards');
        const dialog = await openReview(deleter.page);
        await expect(dialog.getByTestId('conflict-item')).toHaveAttribute('data-entity', 'deck');
        const deletion = dialog.locator('[data-testid="conflict-copy"][data-deleted="true"]');
        await expect(deletion.getByRole('heading')).toContainText('Deleted on This device');
        await deletion.getByTestId('conflict-keep').click();
        await expect(dialog.getByTestId('conflict-done')).toBeVisible();
        await waitForSynced(deleter.page);

        expect(await serverConflicts(client)).toEqual([]);
        expect(await live()).toEqual([]);
        expect((await serverItem(client, 'deck', deck.id)).deleted).toBe(true);
        expect((await serverItem(client, 'card', volga)).deleted).toBe(true);
        // The deck is gone from both devices (the choosing device still has its dialog open, over the empty list).
        await expect(deleter.page.getByTestId('decks-empty')).toBeVisible();
        await expect(deleter.page.getByTestId('conflict-banner')).toHaveCount(0);
        await editor.page.goto('/flashcards');
        await syncNow(editor.page);
        await expect(editor.page.getByTestId('decks-empty')).toBeVisible();
        await expectNoConflictPrompt(editor.page);

        // Nothing is lost: history has the deck, and restoring it brings the edited card back with it.
        const history = await serverHistory(client, 'flashcards');
        expect(history.some((entry) => entry.entity === 'deck' && entry.entityId === deck.id && entry.reason === 'deleted')).toBe(true);
        expect(history.filter((entry) => entry.entity === 'card').map((entry) => entry.data.answer)).toContain('Volga (3,530 km)');

        await dialog.getByTestId('conflict-history-link').click();
        const deletedDeck = deleter.page
          .getByTestId('history-dialog')
          .getByTestId('history-entry')
          .filter({ hasText: 'Deck: Rivers of Europe' })
          .filter({ hasText: 'Deleted' })
          .first();
        await deletedDeck.getByTestId('history-restore').click();
        await expect(deletedDeck.getByTestId('history-restore')).toHaveText('Restored as a copy');
        await waitForSynced(deleter.page);

        const back = await live();
        expect(back).toHaveLength(1);
        expect(back[0].id).not.toBe(deck.id);
        expect(back[0].answers).toEqual(['Volga (3,530 km)', 'Seine']);
        for (const { page } of devices) {
          await page.goto('/flashcards');
          await syncNow(page);
          await expect(deckCard(page, back[0].id).getByTestId('deck-card-count')).toHaveText('2 cards');
          await expectNoConflictPrompt(page);
          await expectCleanHeader(page);
        }
      }
    });
  }

  test('two devices reword the same quiz question: "1 to review" on Quizzes only; the copy that is not chosen goes to history', async ({
    signedInPage,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(150_000);
    const client = api(user);
    const quiz = await client.seedQuiz({
      title: 'Solar system',
      questions: [
        { question: 'Biggest planet?', options: ['Mars', 'Jupiter', 'Venus', 'Earth'], correctAnswer: 1 },
        { question: 'Closest to the sun?', options: ['Mercury', 'Venus', 'Earth', 'Mars'], correctAnswer: 0 },
      ],
    });
    const deck = await client.seedDeck({ name: 'Untouched deck' });
    const [q1, q2] = quiz.questionIds;
    const a: DeviceUnderTest = { context: signedInPage.context(), page: signedInPage };
    const b = await newDevice(user, { contextOptions: { userAgent: SAFARI_ON_MAC } });
    const devices = [a, b];
    for (const device of devices) await openQuizEditor(device.page, quiz.id);

    const wording = ['Which planet is the largest?', 'Which is the biggest planet in the solar system?'];
    await whileApart(devices, async (device, index) => {
      await typeInQuizField(device.page, questionRow(device.page, q1).getByTestId('question-text-input'), wording[index]);
      await expectUnsent(device.page, 1);
    });

    const conflicts = await serverConflicts(client);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ entity: 'quiz', entityId: quiz.id, reason: 'edit_edit', fields: ['questions'] });
    expect(conflicts[0].candidates).toHaveLength(1);
    const wordingOf = (data: Record<string, unknown>) => (data.questions as Array<{ id: string; question: string }>).find((question) => question.id === q1)?.question;
    expect(wordingOf(conflicts[0].current.data)).toBe(wording[0]);
    expect(wordingOf(conflicts[0].candidates[0].data)).toBe(wording[1]);

    for (const { page } of devices) {
      await syncNow(page);
      await page.goto('/quizzes');
      await expectToReview(page, 1);
      await expect(quizCard(page, quiz.id).getByTestId('card-conflict')).toBeVisible();
      await expectCleanHeader(page);

      await page.goto('/flashcards');
      await expect(deckCard(page, deck.id)).toBeVisible();
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);

      await page.goto('/dashboard');
      await expect(page.getByTestId('dashboard-page')).toBeVisible();
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }

    // ── the comparison, question by question ──
    await a.page.goto('/quizzes');
    const dialog = await openReview(a.page);
    await expect(dialog.getByTestId('conflict-item')).toHaveAttribute('data-entity', 'quiz');
    await expect(dialog.getByTestId('conflict-item')).toContainText('Quiz: Solar system');
    const copies = dialog.getByTestId('conflict-copy');
    await expect(copies).toHaveCount(2);
    const current = dialog.locator('[data-testid="conflict-copy"][data-copy-id="current"]');
    const other = copies.filter({ hasText: wording[1] });
    await expect(other.getByRole('heading')).toContainText(LABELS.safari);
    // Only the question that differs is listed, and it is marked on both sides.
    await expect(current.getByTestId('conflict-question')).toHaveCount(1);
    await expect(current.getByTestId('conflict-question')).toHaveAttribute('data-status', 'differs');
    await expect(current.getByTestId('conflict-question')).toContainText(wording[0]);
    await expect(other.getByTestId('conflict-question')).toHaveCount(1);
    await expect(other.getByTestId('conflict-question')).toHaveAttribute('data-status', 'changed');
    await expect(other.getByTestId('conflict-questions')).toContainText('2 questions · 1 different');

    await other.getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-resolved-note')).toContainText('The other copies are in history');
    await expect(a.page.getByTestId('conflict-banner')).toHaveCount(0);
    await waitForSynced(a.page);

    expect(await serverConflicts(client)).toEqual([]);
    const [serverQuiz] = await client.quizzes();
    expect(serverQuiz.questions.map((question) => question.question)).toEqual([wording[1], 'Closest to the sun?']);
    expect(serverQuiz.questions[1].id).toBe(q2);
    const history = await serverHistory(client, 'quizzes');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ entity: 'quiz', entityId: quiz.id, reason: 'conflict_unchosen' });
    expect(wordingOf(history[0].data)).toBe(wording[0]);
    expect(await serverHistory(client, 'flashcards')).toEqual([]);

    await dialog.getByTestId('conflict-history-link').click();
    const entries = a.page.getByTestId('history-dialog').getByTestId('history-entry');
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText('Quiz: Solar system');
    await expect(entries.first()).toContainText('Not chosen in a review');

    for (const { page } of devices) {
      await openQuizEditor(page, quiz.id);
      await syncNow(page);
      await expect(questionRow(page, q1).getByTestId('question-text-input')).toHaveValue(wording[1]);
      await page.goto('/quizzes');
      await expect(quizCard(page, quiz.id)).toBeVisible();
      await expect(quizCard(page, quiz.id).getByTestId('card-conflict')).toHaveCount(0);
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
  });

  test('conflicts on two cards and one quiz: "2 to review" in Flashcards, "1 to review" in Quizzes; the comparison steps between items and each choice lowers the count', async ({
    signedInPage,
    user,
    api,
    newDevice,
  }) => {
    test.setTimeout(180_000);
    const client = api(user);
    const verbs = await client.seedDeck({ name: 'Verbs', cards: [{ question: 'to run (past)', answer: 'ran' }] });
    const nouns = await client.seedDeck({ name: 'Nouns', cards: [{ question: 'plural of mouse', answer: 'mice' }] });
    const quiz = await client.seedQuiz({ title: 'Grammar check' });
    const a: DeviceUnderTest = { context: signedInPage.context(), page: signedInPage };
    const b = await newDevice(user, { contextOptions: { userAgent: SAFARI_ON_MAC } });
    const devices = [a, b];
    for (const { page } of devices) {
      await page.goto('/flashcards');
      await expect(page.getByTestId('deck-card')).toHaveCount(2);
    }

    // Everything below is done without a connection, moving around inside the app.
    await whileApart(devices, async ({ page }, index) => {
      const who = index === 0 ? 'laptop' : 'tablet';
      for (const [deck, text] of [[verbs, `ran (${who})`], [nouns, `mice (${who})`]] as const) {
        await deckCard(page, deck.id).getByTestId('card-edit').click();
        await expect(page.getByTestId('deck-edit-page')).toBeVisible();
        await typeInCard(page, deck.cardIds[0], 'answer', text);
        await page.getByTestId('edit-done').click();
        await expect(page.getByTestId('flashcards-page')).toBeVisible();
      }
      await page.locator('aside').getByRole('link', { name: 'Quizzes' }).click();
      await quizCard(page, quiz.id).getByTestId('card-edit').click();
      await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
      await typeInQuizField(page, page.getByTestId('quiz-title-input'), `Grammar check (${who})`);
      await expectUnsent(page, 3);
    });

    const conflicts = await serverConflicts(client);
    expect(conflicts.map((conflict) => conflict.entity).sort()).toEqual(['card', 'card', 'quiz']);
    expect(conflicts.find((conflict) => conflict.entity === 'quiz')?.fields).toEqual(['title']);

    for (const { page } of devices) {
      await syncNow(page);
      await page.goto('/flashcards');
      await expectToReview(page, 2);
      for (const deck of [verbs, nouns]) await expect(deckCard(page, deck.id).getByTestId('deck-to-review')).toHaveText('1 to review');
      await expectCleanHeader(page);
      // Inside each deck: only that deck's own.
      await openDeckEditor(page, verbs.id);
      await expectToReview(page, 1);
      await page.goto('/quizzes');
      await expectToReview(page, 1);
      await expectCleanHeader(page);
      await page.goto('/dashboard');
      await expect(page.getByTestId('dashboard-page')).toBeVisible();
      await expectNoConflictPrompt(page);
    }

    // ── stepping between the two cards ──
    await b.page.goto('/flashcards');
    const dialog = await openReview(b.page);
    const item = dialog.getByTestId('conflict-item');
    const position = dialog.getByTestId('conflict-position');
    await expect(position).toHaveText('1 of 2');
    await expect(dialog.getByTestId('conflict-prev')).toBeDisabled();
    const firstId = await item.getAttribute('data-conflict-id');
    const firstTitle = await item.locator('p').first().innerText();

    await dialog.getByTestId('conflict-next').click();
    await expect(position).toHaveText('2 of 2');
    await expect(dialog.getByTestId('conflict-next')).toBeDisabled();
    await expect(item).not.toHaveAttribute('data-conflict-id', firstId!);
    const secondTitle = await item.locator('p').first().innerText();
    expect(new Set([firstTitle, secondTitle])).toEqual(new Set(['Card: to run (past)', 'Card: plural of mouse']));

    await dialog.getByTestId('conflict-prev').click();
    await expect(position).toHaveText('1 of 2');
    await expect(item).toHaveAttribute('data-conflict-id', firstId!);

    // ── choosing for the verbs card lowers the count; the nouns card is still waiting ──
    await showItem(dialog, 'to run (past)');
    await dialog.getByTestId('conflict-copy').filter({ hasText: 'ran (tablet)' }).getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-resolved-note')).toBeVisible();
    await expect(position).toHaveCount(0);
    await expect(item).toContainText('Card: plural of mouse');
    await closeDialog(b.page, dialog);
    await expectToReview(b.page, 1);
    await expect(deckCard(b.page, verbs.id).getByTestId('deck-to-review')).toHaveCount(0);
    await expect(deckCard(b.page, nouns.id).getByTestId('deck-to-review')).toHaveText('1 to review');
    await waitForSynced(b.page);

    expect((await serverConflicts(client)).map((conflict) => conflict.entity).sort()).toEqual(['card', 'quiz']);
    expect((await serverItem(client, 'card', verbs.cardIds[0])).data.answer).toBe('ran (tablet)');
    expect((await serverItem(client, 'card', nouns.cardIds[0])).data.answer).toBe('mice (laptop)');

    // Quizzes is untouched by that choice, on both devices; Flashcards is down to one on the other device too.
    await b.page.goto('/quizzes');
    await expectToReview(b.page, 1);
    await syncNow(a.page);
    await a.page.goto('/flashcards');
    await expectToReview(a.page, 1);
    await expect(deckCard(a.page, verbs.id).getByTestId('deck-to-review')).toHaveCount(0);
    await a.page.goto('/quizzes');
    await expectToReview(a.page, 1);

    // ── the rest, from the other device ──
    const quizDialog = await openReview(a.page);
    await expect(quizDialog.locator('[data-testid="conflict-copy"] [data-field="title"]')).toHaveText([/Grammar check \(laptop\)/, /Grammar check \(tablet\)/]);
    await quizDialog.locator('[data-testid="conflict-copy"][data-copy-id="current"]').getByTestId('conflict-keep').click();
    await expect(quizDialog.getByTestId('conflict-done')).toBeVisible();
    await a.page.goto('/flashcards');
    const lastDialog = await openReview(a.page);
    await expect(lastDialog.getByTestId('conflict-position')).toHaveCount(0);
    await lastDialog.getByTestId('conflict-keep-all').click();
    await expect(lastDialog.getByTestId('conflict-done')).toBeVisible();
    await waitForSynced(a.page);

    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'quiz', quiz.id)).data.title).toBe('Grammar check (laptop)');
    const nounsNow = (await client.decks()).find((entry) => entry.id === nouns.id)!;
    expect(nounsNow.cards.map((card) => card.answer)).toEqual(['mice (laptop)', 'mice (tablet)']);
    for (const { page } of devices) {
      await page.goto('/flashcards');
      await syncNow(page);
      await expect(deckCard(page, nouns.id).getByTestId('deck-card-count')).toHaveText('2 cards');
      await expectNoConflictPrompt(page);
      await page.goto('/quizzes');
      await expect(quizCard(page, quiz.id).getByTestId('card-title')).toHaveText('Grammar check (laptop)');
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
  });

  test('a choice made offline is applied once when the device is back; when two devices choose differently the first to arrive wins and nothing is lost', async ({
    signedInPage,
    user,
    api,
    newDevice,
    db,
  }) => {
    test.setTimeout(180_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 3);
    const [a, b, c] = devices;
    for (const { page } of [b, c]) {
      await syncNow(page);
      await page.goto('/flashcards');
      await expectToReview(page, 1);
    }

    // ── both choose while offline, differently ──
    await goOffline(b.context);
    await goOffline(c.context);

    const dialogB = await openReview(b.page);
    await dialogB.getByTestId('conflict-copy').filter({ hasText: TEXT.b }).getByTestId('conflict-keep').click();
    await expect(dialogB.getByTestId('conflict-resolved-note')).toContainText('Your choice will be sent when you are back online');
    await expect(b.page.getByTestId('conflict-banner')).toHaveCount(0);
    await expectUnsent(b.page, 1);
    expect((await unsentOps(b.page))[0]).toMatchObject({ kind: 'resolve' });

    const dialogC = await openReview(c.page);
    await dialogC.locator('[data-testid="conflict-copy"][data-copy-id="current"]').getByTestId('conflict-keep').click();
    await expect(dialogC.getByTestId('conflict-resolved-note')).toContainText('Your choice will be sent when you are back online');
    await expect(c.page.getByTestId('conflict-banner')).toHaveCount(0);
    await expectUnsent(c.page, 1);

    // Offline, each device already shows what its student chose; the server knows nothing yet.
    for (const [device, dialog, text] of [[b, dialogB, TEXT.b], [c, dialogC, TEXT.a]] as const) {
      await closeDialog(device.page, dialog);
      await deckCard(device.page, deck.id).getByTestId('card-edit').click();
      await expect(editRow(device.page, cardId).getByTestId('card-answer-input')).toHaveValue(text);
    }
    expect(await serverConflicts(client)).toHaveLength(1);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.a);

    // ── B's choice arrives first and is the one that counts ──
    await goOnline(b.context);
    await waitForSynced(b.page);
    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.b);
    const afterFirst = await serverHistory(client, 'flashcards');
    expect(afterFirst.map((entry) => entry.data.answer).sort()).toEqual([TEXT.a, TEXT.c].sort());

    // ── C's arrives second: it changes nothing, and C comes round to the answer that won ──
    const pushed = c.page.waitForResponse((response) => response.url().endsWith('/api/sync/push') && response.request().method() === 'POST');
    await goOnline(c.context);
    const results = ((await (await pushed).json()) as { results: Array<{ status: string }> }).results;
    expect(results.map((result) => result.status)).toEqual(['noop']);
    await waitForSynced(c.page);
    await syncNow(c.page);
    await expect(editRow(c.page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.b);

    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.b);
    // Applied exactly once: one resolution, and each copy that lost is in history once.
    expect(await db.query('SELECT status FROM sync_conflicts WHERE user_id = $1::uuid', [user.id])).toEqual([{ status: 'resolved' }]);
    const history = await serverHistory(client, 'flashcards');
    expect(history.map((entry) => entry.data.answer).sort()).toEqual([TEXT.a, TEXT.c].sort());
    expect((await client.decks())[0].cards).toHaveLength(2);

    for (const { page } of [a, b, c]) {
      await openDeckEditor(page, deck.id);
      await syncNow(page);
      await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.b);
      await expect(page.getByTestId('edit-row')).toHaveCount(2);
      await expectNoConflictPrompt(page);
      await page.goto('/flashcards');
      await expect(deckCard(page, deck.id)).toBeVisible();
      await expectNoConflictPrompt(page);
      await expectCleanHeader(page);
    }
    // Nothing was re-sent by the reloads.
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.b);
    expect(await serverHistory(client, 'flashcards')).toHaveLength(2);
  });

  test('an open conflict is still there after a reload, an offline restart and a crash', async ({ signedInPage, user, api, newDevice }) => {
    test.setTimeout(150_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 2);
    const [, b] = devices;
    let page = b.page;

    await syncNow(page);
    await page.goto('/flashcards');
    await expectToReview(page, 1);
    const stored = await readLocalStore<{ id: string }>(page, 'conflicts');
    expect(stored).toHaveLength(1);

    await page.reload();
    await expectToReview(page, 1);
    await expect(deckCard(page, deck.id).getByTestId('deck-to-review')).toHaveText('1 to review');

    // With no connection the question is still asked, from what is on the device.
    await waitForServiceWorker(page);
    await goOffline(b.context);
    await page.reload();
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    await expectToReview(page, 1);
    const offlineDialog = await openReview(page);
    await expect(offlineDialog.getByTestId('conflict-copy')).toHaveCount(2);
    await expect(offlineDialog.getByTestId('conflict-copy').filter({ hasText: TEXT.b }).getByRole('heading')).toContainText('This device');

    // The tab dies, still offline.
    page = await crashAndReopen(page);
    await expectToReview(page, 1);
    expect(await readLocalStore<{ id: string }>(page, 'conflicts')).toEqual(stored);

    await goOnline(b.context);
    await waitForSynced(page);
    page = await crashAndReopen(page);
    await expectToReview(page, 1);
    await openDeckEditor(page, deck.id);
    await expectToReview(page, 1);
    await expect(editRow(page, cardId).getByTestId('card-to-review')).toBeVisible();

    // The server never stopped holding both copies, and the choice still works afterwards.
    const conflicts = await serverConflicts(client);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].id).toBe(stored![0].id);
    expect([conflicts[0].current.data.answer, conflicts[0].candidates[0].data.answer]).toEqual([TEXT.a, TEXT.b]);

    const dialog = await openReview(page);
    await dialog.getByTestId('conflict-copy').filter({ hasText: TEXT.b }).getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-done')).toBeVisible();
    await waitForSynced(page);
    expect(await serverConflicts(client)).toEqual([]);
    expect((await serverItem(client, 'card', cardId)).data.answer).toBe(TEXT.b);
    expect(await readLocalStore(page, 'conflicts')).toEqual([]);
    await page.reload();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await expect(editRow(page, cardId).getByTestId('card-answer-input')).toHaveValue(TEXT.b);
    await expectNoConflictPrompt(page);
  });

  test('a device with something to review keeps syncing everything else, in both directions', async ({ signedInPage, user, api, newDevice, db }) => {
    test.setTimeout(150_000);
    const { deck, cardId, devices, client } = await devicesRewriteTheSameAnswer(signedInPage, user, api, newDevice, 2);
    const [a, b] = devices;
    const otherCard = deck.cardIds[1];
    for (const { page } of devices) {
      await syncNow(page);
      await openDeckEditor(page, deck.id);
      await expectToReview(page, 1);
    }

    // ── B, with the conflict open, goes on working: another field of the same card, another card, a new card, the deck name ──
    await typeInCard(b.page, cardId, 'question', 'What do the letters ATP stand for?');
    await typeInCard(b.page, otherCard, 'answer', 'In the mitochondria (and chloroplasts)');
    const added = await addCardInEditor(b.page, 'What is ADP?', 'Adenosine diphosphate');
    await renameDeckInEditor(b.page, 'Cell energy (revised)');
    await waitForSynced(b.page);
    await expectCleanHeader(b.page);

    const expectServer = async (cards: Array<{ id: string; question: string; answer: string }>, name: string) => {
      const [serverDeck] = await client.decks();
      expect(serverDeck.name).toBe(name);
      expect(serverDeck.cards.map(({ id, question, answer }) => ({ id, question, answer }))).toEqual(cards);
    };
    const afterB = [
      { id: cardId, question: 'What do the letters ATP stand for?', answer: TEXT.a },
      { id: otherCard, question: 'Where is ATP made?', answer: 'In the mitochondria (and chloroplasts)' },
      { id: added, question: 'What is ADP?', answer: 'Adenosine diphosphate' },
    ];
    await expectServer(afterB, 'Cell energy (revised)');

    // The conflict is still the same one, and its waiting copy follows the card on the field nobody disputes.
    let conflicts = await serverConflicts(client);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].fields).toEqual(['answer']);
    expect(conflicts[0].current.data).toMatchObject({ question: 'What do the letters ATP stand for?', answer: TEXT.a });
    expect(conflicts[0].candidates[0].data).toMatchObject({ question: 'What do the letters ATP stand for?', answer: TEXT.b });

    // ── A receives all of it, still has its "1 to review", and its own edits travel back ──
    await syncNow(a.page);
    await expect.poll(() => editorCards(a.page)).toEqual(afterB);
    await expect(a.page.getByTestId('deck-name-input')).toHaveValue('Cell energy (revised)');
    await expectToReview(a.page, 1);
    await typeInCard(a.page, added, 'answer', 'Adenosine diphosphate (two phosphates)');
    await waitForSynced(a.page);
    await syncNow(b.page);
    await expect(editRow(b.page, added).getByTestId('card-answer-input')).toHaveValue('Adenosine diphosphate (two phosphates)');
    await expectToReview(b.page, 1);
    await expectCleanHeader(a.page);
    await expectCleanHeader(b.page);

    // ── the conflicted card can still be studied; the review is saved like any other ──
    await a.page.goto(`/flashcards/${deck.id}/study`);
    await expect(a.page.getByTestId('study-session')).toBeVisible();
    await expectToReview(a.page, 1);
    await expect(a.page.getByTestId('study-card')).toHaveAttribute('data-card-id', cardId);
    await expect(a.page.getByTestId('study-card').getByTestId('card-to-review')).toBeVisible();
    await a.page.getByTestId('study-flip').first().click();
    await expect(a.page.getByTestId('study-answer')).toHaveText(TEXT.a);
    await a.page.getByTestId('study-rate-5').click();
    await expect(a.page.getByTestId('study-card')).toHaveAttribute('data-card-id', otherCard);
    await waitForSynced(a.page);
    expect(await db.query('SELECT card_id, quality FROM flashcard_review_log WHERE user_id = $1::uuid', [user.id])).toEqual([{ card_id: cardId, quality: 5 }]);
    expect((await serverItem(client, 'card', cardId)).data.repetitions).toBe(1);

    conflicts = await serverConflicts(client);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].candidates[0].data.answer).toBe(TEXT.b);

    // ── and when the student finally chooses, none of the later work is undone ──
    await openDeckEditor(b.page, deck.id);
    await syncNow(b.page);
    const dialog = await openReview(b.page);
    await expect(dialog.locator('[data-testid="conflict-copy"] [data-field="question"]')).toHaveText([/What do the letters ATP stand for\?/, /What do the letters ATP stand for\?/]);
    await dialog.getByTestId('conflict-copy').filter({ hasText: TEXT.b }).getByTestId('conflict-keep').click();
    await expect(dialog.getByTestId('conflict-done')).toBeVisible();
    await waitForSynced(b.page);
    expect(await serverConflicts(client)).toEqual([]);
    await expectServer(
      [
        { id: cardId, question: 'What do the letters ATP stand for?', answer: TEXT.b },
        afterB[1],
        { id: added, question: 'What is ADP?', answer: 'Adenosine diphosphate (two phosphates)' },
      ],
      'Cell energy (revised)',
    );
    expect((await serverItem(client, 'card', cardId)).data.repetitions, 'the review made while the conflict was open still counts').toBe(1);
  });
});
