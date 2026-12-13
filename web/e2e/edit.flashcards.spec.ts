import type { Page } from '@playwright/test';
import {
  test,
  expect,
  crashAndReopen,
  goOffline,
  goOnline,
  returnToTab,
  waitForDraft,
  waitForServiceWorker,
  waitForSynced,
  type ApiClient,
  type Db,
} from './support/fixtures';

// ───────────────────────────── what a deck looks like ─────────────────────────────

interface CardRow {
  id: string;
  question: string;
  answer: string;
}

/** Everything the deck editor edits — the same shape on screen, in the test's model, on the server and in the database. */
interface DeckState {
  name: string;
  category: string | null;
  tags: string[];
  cards: CardRow[];
}

const isBlank = (card: CardRow): boolean => card.question.trim() === '' && card.answer.trim() === '';
const ids = (state: DeckState): string[] => state.cards.map((card) => card.id);
const sorted = (values: readonly string[]): string[] => [...values].sort();

/** The editor's rows and deck details, read from the page as the student sees them. */
async function readScreen(page: Page): Promise<DeckState> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="deck-edit-page"]');
    if (!root) throw new Error('The deck editor is not on screen');
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="edit-row"]'));
    rows.forEach((row, index) => {
      // The row's own idea of where it is must agree with where it is drawn.
      if (row.getAttribute('data-index') !== String(index)) throw new Error(`Row ${index} says it is row ${row.getAttribute('data-index')}`);
    });
    return {
      name: root.querySelector<HTMLInputElement>('[data-testid="deck-name-input"]')?.value ?? '',
      category: root.querySelector<HTMLSelectElement>('[data-testid="deck-category-select"]')?.value || null,
      tags: Array.from(root.querySelectorAll('[data-testid="deck-tags-input-chip"] > span'), (chip) => chip.getAttribute('title') ?? ''),
      cards: rows.map((row) => ({
        id: row.getAttribute('data-card-id') ?? '',
        question: row.querySelector<HTMLTextAreaElement>('[data-testid="card-question-input"]')?.value ?? '',
        answer: row.querySelector<HTMLTextAreaElement>('[data-testid="card-answer-input"]')?.value ?? '',
      })),
    };
  });
}

const rowIds = (page: Page): Promise<string[]> =>
  page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="edit-row"]'), (row) => row.getAttribute('data-card-id') ?? ''));

/** The deck as the server holds it (what any other device would be given), cards in the order the app shows them. */
async function readServer(client: ApiClient, deckId: string): Promise<DeckState> {
  const deck = (await client.decks()).find((entry) => entry.id === deckId);
  if (!deck) throw new Error(`The server has no live deck ${deckId}`);
  const cards = [...deck.cards].sort(
    (a, b) =>
      a.position - b.position ||
      String(a.data.createdAt ?? '').localeCompare(String(b.data.createdAt ?? '')) ||
      a.id.localeCompare(b.id),
  );
  return {
    name: deck.name,
    category: (deck.data.category as string | null | undefined) ?? null,
    tags: (deck.data.tags as string[] | undefined) ?? [],
    cards: cards.map(({ id, question, answer }) => ({ id, question, answer })),
  };
}

/** The same, straight from the tables. */
async function readDatabase(db: Db, deckId: string): Promise<DeckState> {
  const deck = await db.one<{ name: string; category: string | null; tags: string[] | null }>(
    'SELECT name, category, tags FROM flashcard_decks WHERE id = $1::uuid',
    [deckId],
  );
  if (!deck) throw new Error(`The database has no deck ${deckId}`);
  const cards = await db.query<CardRow>(
    'SELECT id::text AS id, question, answer FROM flashcards WHERE deck_id = $1::uuid ORDER BY position, created_at, id',
    [deckId],
  );
  return { name: deck.name, category: deck.category ?? null, tags: deck.tags ?? [], cards };
}

/** The editor says "Saved" and the app has sent everything to the server. */
async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
  await waitForSynced(page);
  await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
}

/** From now on, every value the editor's save status takes is remembered in the page. */
async function recordSaveStates(page: Page): Promise<void> {
  await page.evaluate(() => {
    const status = document.querySelector('[data-testid="edit-save-status"]');
    if (!status) throw new Error('No save status on screen');
    const seen = [status.getAttribute('data-state') ?? ''];
    (window as unknown as { __saveStates: string[] }).__saveStates = seen;
    new MutationObserver(() => {
      const state = status.getAttribute('data-state') ?? '';
      if (seen[seen.length - 1] !== state) seen.push(state);
    }).observe(status, { attributes: true, attributeFilter: ['data-state'] });
  });
}

const recordedSaveStates = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __saveStates: string[] }).__saveStates);

// ───────────────────────────── the test's own model of the editor ─────────────────────────────

/** The editor keeps at most this many undo steps (DeckEditorSession). */
const HISTORY_LIMIT = 100;

/** Undo history as the test expects it: every step is a whole state. */
class Timeline<T> {
  past: T[] = [];
  future: T[] = [];

  constructor(public present: T) {}

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  commit(next: T): void {
    this.past.push(this.present);
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.present = next;
    this.future = [];
  }

  undo(): void {
    const previous = this.past.pop();
    if (previous === undefined) throw new Error('The model has nothing to undo');
    this.future.unshift(this.present);
    this.present = previous;
  }

  redo(): void {
    const next = this.future.shift();
    if (next === undefined) throw new Error('The model has nothing to redo');
    this.past.push(this.present);
    this.present = next;
  }

  /** Every state the history holds. */
  all(): T[] {
    return [...this.past, this.present, ...this.future];
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Drives the deck editor the way a student does and keeps the expected state
 * next to it. Every action is one undo step in the model, exactly as the
 * editor promises: a fill of one field, one press of a button.
 */
class DeckEditor {
  readonly timeline: Timeline<DeckState>;
  /** Check the whole screen against the model after every single action. */
  verifyEach = true;
  /** Cards made with Add that never held any text: the editor keeps those rows but does not save them as cards. */
  readonly neverTyped = new Set<string>();

  constructor(
    public page: Page,
    start: DeckState,
  ) {
    this.timeline = new Timeline(structuredClone(start));
  }

  get present(): DeckState {
    return this.timeline.present;
  }

  /** What the server must hold for the state on screen. */
  get savedPresent(): DeckState {
    return { ...this.present, cards: this.present.cards.filter((card) => !(isBlank(card) && this.neverTyped.has(card.id))) };
  }

  private rows() {
    return this.page.getByTestId('edit-row');
  }

  private async changed(change: (draft: DeckState) => void, what: string): Promise<void> {
    const next = structuredClone(this.present);
    change(next);
    this.timeline.commit(next);
    if (this.verifyEach) await this.expectScreen(`after ${what}`);
  }

  async expectScreen(when = ''): Promise<void> {
    await expect.poll(() => readScreen(this.page), { message: `The editor shows exactly the expected deck ${when}`.trim() }).toEqual(this.present);
  }

  async expectButtons(): Promise<void> {
    const undo = this.page.getByTestId('edit-undo');
    const redo = this.page.getByTestId('edit-redo');
    if (this.timeline.canUndo) await expect(undo).toBeEnabled();
    else await expect(undo).toBeDisabled();
    if (this.timeline.canRedo) await expect(redo).toBeEnabled();
    else await expect(redo).toBeDisabled();
  }

  async typeQuestion(index: number, text: string): Promise<void> {
    await this.rows().nth(index).getByTestId('card-question-input').fill(text);
    this.neverTyped.delete(this.present.cards[index].id);
    await this.changed((deck) => {
      deck.cards[index].question = text;
    }, `typing the question of card ${index + 1}`);
  }

  async typeAnswer(index: number, text: string): Promise<void> {
    await this.rows().nth(index).getByTestId('card-answer-input').fill(text);
    this.neverTyped.delete(this.present.cards[index].id);
    await this.changed((deck) => {
      deck.cards[index].answer = text;
    }, `typing the answer of card ${index + 1}`);
  }

  async rename(name: string): Promise<void> {
    await this.page.getByTestId('deck-name-input').fill(name);
    await this.changed((deck) => {
      deck.name = name;
    }, 'renaming the deck');
  }

  /** Presses Add; returns the new row's id. */
  async add(): Promise<string> {
    const before = this.present.cards.length;
    await this.page.getByTestId('edit-add').click();
    await expect(this.rows()).toHaveCount(before + 1);
    const id = (await this.rows().nth(before).getAttribute('data-card-id')) ?? '';
    expect(id, 'a new row has its own id').toMatch(/^[0-9a-f-]{36}$/);
    expect(ids(this.present), 'the new row is not a copy of an existing one').not.toContain(id);
    this.neverTyped.add(id);
    await this.changed((deck) => {
      deck.cards.push({ id, question: '', answer: '' });
    }, 'Add');
    return id;
  }

  async remove(index: number): Promise<void> {
    await this.rows().nth(index).getByTestId('row-remove').click();
    await this.changed((deck) => {
      deck.cards.splice(index, 1);
    }, `removing card ${index + 1}`);
  }

  async move(index: number, delta: -1 | 1): Promise<void> {
    await this.rows()
      .nth(index)
      .getByTestId(delta === -1 ? 'row-up' : 'row-down')
      .click();
    await this.changed((deck) => {
      const [card] = deck.cards.splice(index, 1);
      deck.cards.splice(index + delta, 0, card);
    }, `moving card ${index + 1} ${delta === -1 ? 'up' : 'down'}`);
  }

  /** Presses Shuffle. The new order is the editor's choice; it must be the same cards in a different order. */
  async shuffle(): Promise<string[]> {
    const before = ids(this.present);
    await this.page.getByTestId('edit-shuffle').click();
    let after: string[] = [];
    await expect
      .poll(
        async () => {
          after = await rowIds(this.page);
          return after.join() !== before.join();
        },
        { message: 'Shuffle changes the order' },
      )
      .toBe(true);
    expect(sorted(after), 'Shuffle keeps exactly the same cards').toEqual(sorted(before));
    await this.changed((deck) => {
      const byId = new Map(deck.cards.map((card) => [card.id, card]));
      deck.cards = after.map((id) => byId.get(id) as CardRow);
    }, 'Shuffle');
    return after;
  }

  async addTag(tag: string): Promise<void> {
    const input = this.page.getByTestId('deck-tags-input');
    await input.fill(tag);
    await input.press('Enter');
    await this.changed((deck) => {
      deck.tags.push(tag);
    }, `adding the tag "${tag}"`);
  }

  async removeTag(index: number): Promise<void> {
    await this.page.getByTestId('deck-tags-input-remove').nth(index).click();
    await this.changed((deck) => {
      deck.tags.splice(index, 1);
    }, `removing tag ${index + 1}`);
  }

  async setCategory(value: string): Promise<void> {
    await this.page.getByTestId('deck-category-select').selectOption(value);
    await this.changed((deck) => {
      deck.category = value === '' ? null : value;
    }, `choosing the category "${value}"`);
  }

  async undo(): Promise<void> {
    await this.page.getByTestId('edit-undo').click();
    this.timeline.undo();
    if (this.verifyEach) await this.expectScreen(`after Undo (${this.timeline.past.length} steps left)`);
  }

  async redo(): Promise<void> {
    await this.page.getByTestId('edit-redo').click();
    this.timeline.redo();
    if (this.verifyEach) await this.expectScreen(`after Redo (${this.timeline.future.length} steps left)`);
  }

  /** Changes every state of the history at once: what another device's edit does to this editor. */
  applyEverywhere(change: (deck: DeckState) => void): void {
    this.timeline.all().forEach(change);
  }
}

// ───────────────────────────── set-up ─────────────────────────────

const makeCards = (count: number, label: string) =>
  Array.from({ length: count }, (_, index) => ({ question: `${label} question ${index + 1}`, answer: `${label} answer ${index + 1}` }));

const draftKey = (deckId: string): string => `deck-edit:${deckId}`;

interface DeckDraft {
  history: { past: DeckState[]; present: DeckState; future: DeckState[] };
  pending: { target: { kind: 'name' } | { kind: 'card'; cardId: string; field: 'question' | 'answer' }; value: string } | null;
}

/** True when the editor's draft on the device shows exactly `expected` (typed text included). */
function draftShows(draft: DeckDraft, expected: DeckState): boolean {
  const shown = structuredClone(draft.history.present);
  const pending = draft.pending;
  if (pending) {
    const target = pending.target;
    if (target.kind === 'name') shown.name = pending.value;
    else {
      const card = shown.cards.find((entry) => entry.id === target.cardId);
      if (card) card[target.field] = pending.value;
    }
  }
  const plain = (deck: DeckState) =>
    JSON.stringify({
      name: deck.name,
      category: deck.category,
      tags: deck.tags,
      cards: deck.cards.map(({ id, question, answer }) => ({ id, question, answer })),
    });
  return plain(shown) === plain(expected);
}

const test$ = test.extend<{
  /** Seeds a deck on the server, signs the test's page in straight on its editor and returns a driver for it. */
  openDeck: (options?: { cards?: number; name?: string }) => Promise<{ deckId: string; editor: DeckEditor; start: DeckState; client: ApiClient }>;
}>({
  openDeck: async ({ page, user, api, signInAs }, provide) => {
    await provide(async (options = {}) => {
      const client = api(user);
      const name = options.name ?? 'Organic chemistry';
      const cards = makeCards(options.cards ?? 5, 'Seeded');
      const deck = await client.seedDeck({ name, cards });
      const start: DeckState = {
        name,
        category: null,
        tags: [],
        cards: cards.map((card, index) => ({ id: deck.cardIds[index], ...card })),
      };
      await signInAs(page, user, { route: `/flashcards/${deck.id}/edit` });
      await expect(page.getByTestId('deck-edit-page')).toBeVisible();
      const editor = new DeckEditor(page, start);
      await editor.expectScreen('when it opens');
      await editor.expectButtons();
      return { deckId: deck.id, editor, start, client };
    });
  },
});

// ───────────────────────────── the tests ─────────────────────────────

test$.describe('editing a flashcard deck', () => {
  test$('a new card that is typed into goes from "Saving…" to "Saved" and is on the server', async ({ page, db, openDeck }) => {
    const { deckId, editor, client } = await openDeck({ cards: 3 });

    await recordSaveStates(page);
    const id = await editor.add();
    // The cursor is in the new card, ready to type.
    await expect(page.locator(`[data-card-id="${id}"]`).getByTestId('card-question-input')).toBeFocused();
    await editor.typeQuestion(3, 'What is a nucleophile?');
    await editor.typeAnswer(3, 'A species that donates an electron pair');

    await waitSaved(page);
    const states = await recordedSaveStates(page);
    expect(states[0]).toBe('saved');
    expect(states).toContain('saving');
    expect(states[states.length - 1]).toBe('saved');
    expect(states).not.toContain('error');
    await expect(page.getByTestId('edit-save-status')).toHaveText('Saved');

    const server = await readServer(client, deckId);
    expect(server).toEqual(editor.present);
    expect(server.cards[3]).toEqual({ id, question: 'What is a nucleophile?', answer: 'A species that donates an electron pair' });
    expect(await readDatabase(db, deckId)).toEqual(editor.present);
  });

  test$('a removed card is gone everywhere; Undo brings back the very same card in the same place; Redo removes it again', async ({ page, db, openDeck }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 5 });
    const removed = start.cards[2];
    const before = (await client.decks()).find((deck) => deck.id === deckId)?.cards.find((card) => card.id === removed.id);
    expect(before).toBeTruthy();

    await editor.remove(2);
    await expect(page.locator(`[data-card-id="${removed.id}"]`)).toHaveCount(0);
    await expect(page.getByTestId('edit-row')).toHaveCount(4);
    await waitSaved(page);
    expect(ids(await readServer(client, deckId))).not.toContain(removed.id);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);

    await editor.undo();
    // Same id, same text, same place: the third card again.
    const restoredRow = page.getByTestId('edit-row').nth(2);
    await expect(restoredRow).toHaveAttribute('data-card-id', removed.id);
    await expect(restoredRow.getByTestId('card-question-input')).toHaveValue(removed.question);
    await expect(restoredRow.getByTestId('card-answer-input')).toHaveValue(removed.answer);
    expect(editor.present).toEqual(start);
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);
    expect(await readDatabase(db, deckId)).toEqual(start);
    // It is the card that was there before, not a new one made to look like it: its study schedule came back with it.
    const after = (await client.decks()).find((deck) => deck.id === deckId)?.cards.find((card) => card.id === removed.id);
    expect(after?.data.createdAt).toBe(before?.data.createdAt);
    expect(after?.data.nextDue).toBe(before?.data.nextDue);
    expect(after?.data.easeFactor).toBe(before?.data.easeFactor);
    expect(after?.data.repetitions).toBe(before?.data.repetitions);

    await editor.redo();
    await expect(page.locator(`[data-card-id="${removed.id}"]`)).toHaveCount(0);
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(ids(await readDatabase(db, deckId))).not.toContain(removed.id);
    await editor.expectButtons();
  });

  test$('reordering with the arrows: the order on screen is the order on the server and on a second device', async ({ page, user, db, openDeck, newDevice }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 6 });

    // A second device already has the same editor open.
    const other = await newDevice(user, { route: `/flashcards/${deckId}/edit` });
    await expect.poll(() => rowIds(other.page)).toEqual(ids(start));

    await expect(page.getByTestId('edit-row').first().getByTestId('row-up')).toBeDisabled();
    await expect(page.getByTestId('edit-row').last().getByTestId('row-down')).toBeDisabled();

    await editor.move(0, 1); // 2 1 3 4 5 6
    await editor.move(1, 1); // 2 3 1 4 5 6
    await editor.move(5, -1); // 2 3 1 4 6 5
    await editor.move(4, -1); // 2 3 1 6 4 5
    const [c1, c2, c3, c4, c5, c6] = ids(start);
    expect(ids(editor.present)).toEqual([c2, c3, c1, c6, c4, c5]);

    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);

    // The device that was open all along shows the new order when the student looks at it …
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    // … and a device that opens the deck only now starts with it.
    const third = await newDevice(user, { route: `/flashcards/${deckId}/edit` });
    await expect.poll(() => readScreen(third.page)).toEqual(editor.present);
  });

  test$('Shuffle keeps the same cards in a new order; Undo restores the exact old order; Redo the exact shuffled one', async ({ page, db, openDeck }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 8 });

    const shuffled = await editor.shuffle();
    expect(shuffled).not.toEqual(ids(start));
    expect(sorted(shuffled)).toEqual(sorted(ids(start)));
    expect(new Set(shuffled).size).toBe(8);
    await waitSaved(page);
    expect(ids(await readServer(client, deckId))).toEqual(shuffled);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);

    // A second shuffle is again a different order of the same cards.
    const again = await editor.shuffle();
    expect(again).not.toEqual(shuffled);

    await editor.undo();
    expect(await rowIds(page)).toEqual(shuffled);
    await editor.undo();
    expect(await rowIds(page)).toEqual(ids(start));
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);
    expect(await readDatabase(db, deckId)).toEqual(start);

    await editor.redo();
    expect(await rowIds(page)).toEqual(shuffled);
    await waitSaved(page);
    expect(ids(await readServer(client, deckId))).toEqual(shuffled);
    await editor.redo();
    expect(await rowIds(page)).toEqual(again);
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);
  });

  test$('Undo never drops an edit: every step back and every step forward is exactly the state it was', async ({ page, db, openDeck }) => {
    test$.setTimeout(120_000);
    const { deckId, editor, start, client } = await openDeck({ cards: 5, name: 'Undo deck' });

    // Nothing below waits for "Saved": the student just keeps going.
    await editor.typeQuestion(0, 'First question, rewritten');
    await editor.typeAnswer(0, 'First answer, rewritten');
    await editor.typeAnswer(2, 'Third answer, rewritten');
    await editor.rename('Undo deck, renamed once');
    await editor.add();
    await editor.typeQuestion(5, 'A brand-new question');
    await editor.typeAnswer(5, 'A brand-new answer');
    await editor.remove(1);
    await editor.move(3, -1);
    await editor.move(0, 1);
    await editor.shuffle();
    await editor.addTag('biology');
    await editor.addTag('exam week');
    await editor.setCategory('science');
    await editor.removeTag(0);
    await editor.rename('Undo deck, renamed twice');
    await editor.typeQuestion(1, 'Typed after the rename');
    await editor.shuffle();
    await editor.setCategory('history');
    await editor.remove(4);

    // Typing and pressing Undo at once, long before "Saved" can show.
    const beforeTyping = structuredClone(editor.present);
    editor.verifyEach = false;
    await editor.typeAnswer(3, 'Typed and undone at once');
    editor.verifyEach = true;
    await editor.undo();
    expect(editor.present).toEqual(beforeTyping);
    await editor.redo();
    expect(editor.present.cards[3].answer).toBe('Typed and undone at once');

    const final = structuredClone(editor.present);
    const steps = editor.timeline.past.length;
    expect(steps).toBe(21);

    // All the way back, one press at a time (each press is checked against the whole screen).
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);
    expect(await readDatabase(db, deckId)).toEqual(start);

    // And all the way forward again.
    for (let step = 0; step < steps; step += 1) await editor.redo();
    expect(editor.present).toEqual(final);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(final);
    expect(await readDatabase(db, deckId)).toEqual(final);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
  });

  for (const seed of [7, 1984, 31337]) {
    test$(`Undo, Redo, Shuffle, Add and Remove pressed as fast as possible end exactly where they should (seed ${seed})`, async ({ page, db, openDeck }) => {
      test$.setTimeout(120_000);
      const { deckId, editor, client } = await openDeck({ cards: 8 });
      editor.verifyEach = false;
      const random = mulberry32(seed);
      const counts = { undo: 0, redo: 0, shuffle: 0, add: 0, remove: 0 };

      for (let action = 0; action < 70; action += 1) {
        const size = editor.present.cards.length;
        const choices: Array<keyof typeof counts> = [];
        if (editor.timeline.canUndo) choices.push('undo', 'undo', 'undo');
        if (editor.timeline.canRedo) choices.push('redo', 'redo');
        if (size >= 2) choices.push('shuffle', 'shuffle');
        if (size < 14) choices.push('add', 'add');
        if (size > 3) choices.push('remove', 'remove');
        const choice = choices[Math.floor(random() * choices.length)];
        counts[choice] += 1;
        if (choice === 'undo') await editor.undo();
        else if (choice === 'redo') await editor.redo();
        else if (choice === 'shuffle') await editor.shuffle();
        else if (choice === 'add') await editor.add();
        else await editor.remove(Math.floor(random() * size));
      }
      // The sequence really mixed everything.
      for (const [name, count] of Object.entries(counts)) expect(count, `${name} was pressed`).toBeGreaterThan(3);

      await editor.expectScreen('after the burst');
      await editor.expectButtons();
      const shown = ids(await readScreen(page));
      expect(new Set(shown).size, 'no row is shown twice').toBe(shown.length);

      await waitSaved(page);
      await editor.expectScreen('once everything is saved');
      const server = await readServer(client, deckId);
      expect(server).toEqual(editor.savedPresent);
      expect(new Set(ids(server)).size, 'no card is on the server twice').toBe(server.cards.length);
      expect(await readDatabase(db, deckId)).toEqual(editor.savedPresent);
      await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

      // The history survived the burst too: everything can still be walked back to the first state.
      editor.verifyEach = true;
      while (editor.timeline.canUndo) await editor.undo();
      await waitSaved(page);
      expect(await readServer(client, deckId)).toEqual(editor.savedPresent);
      expect(await readDatabase(db, deckId)).toEqual(editor.savedPresent);
      await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
    });
  }

  test$('after a reload the edits are there and Undo still steps back through every one of them', async ({ page, db, openDeck }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 6 });

    await editor.typeQuestion(0, 'Edited before the reload');
    await editor.remove(2);
    await editor.move(1, 1);
    await editor.shuffle();
    await editor.add();
    await editor.addTag('chapter 4');
    // The last thing typed is still "being typed" when the page reloads.
    await editor.typeAnswer(5, 'Typed just before the reload');
    const beforeReload = structuredClone(editor.present);

    await page.reload();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await editor.expectScreen('after the reload');
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(beforeReload);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(7);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);

    for (let step = 0; step < 4; step += 1) await editor.redo();
    await waitSaved(page);
    expect(await readScreen(page)).toEqual(editor.present);
    expect(await readServer(client, deckId)).toEqual(editor.savedPresent);
    expect(await readDatabase(db, deckId)).toEqual(editor.savedPresent);
  });

  test$('after the tab crashes the edits are there and Undo still steps back through every one of them', async ({ page, db, openDeck }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 6 });

    await editor.rename('Renamed before the crash');
    await editor.typeAnswer(1, 'Edited before the crash');
    await editor.remove(4);
    await editor.shuffle();
    await editor.move(2, -1);
    await editor.setCategory('math');
    // Still being typed when the tab dies.
    await editor.typeQuestion(0, 'Half a sentence, then the tab cra');
    const beforeCrash = structuredClone(editor.present);

    await waitForDraft<DeckDraft>(page, draftKey(deckId), (draft) => draftShows(draft, beforeCrash));
    editor.page = await crashAndReopen(page);
    const reopened = editor.page;
    await expect(reopened.getByTestId('deck-edit-page')).toBeVisible();
    await editor.expectScreen('after the crash');
    await editor.expectButtons();
    await waitSaved(reopened);
    expect(await readServer(client, deckId)).toEqual(beforeCrash);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(7);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await editor.expectButtons();
    await waitSaved(reopened);
    expect(await readServer(client, deckId)).toEqual(start);

    for (let step = 0; step < steps - 2; step += 1) await editor.redo();
    await waitSaved(reopened);
    expect(await readScreen(reopened)).toEqual(editor.present);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);
  });

  test$('Undo and more edits while offline all reach the server once the connection is back', async ({ page, context, db, openDeck }) => {
    const { deckId, editor, client } = await openDeck({ cards: 6 });

    await editor.typeQuestion(0, 'Edited while online');
    await editor.remove(3);
    await editor.shuffle();
    await editor.rename('Edited while online');
    await waitSaved(page);
    const online = structuredClone(editor.present);
    expect(await readServer(client, deckId)).toEqual(online);

    await waitForServiceWorker(page);
    await goOffline(context);
    await editor.undo(); // the rename
    await editor.undo(); // the shuffle
    await editor.undo(); // the removed card is back
    await editor.typeAnswer(4, 'Edited while offline');
    await editor.move(0, 1);
    await editor.shuffle();
    await editor.undo();
    await editor.add();
    await editor.typeQuestion(6, 'Written offline');
    await editor.typeAnswer(6, 'Also written offline');

    // Safe on this device; nothing has reached the server.
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'offline');
    expect(await readServer(client, deckId)).toEqual(online);

    await goOnline(context);
    await waitSaved(page);
    await editor.expectScreen('after reconnecting');
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(await readDatabase(db, deckId)).toEqual(editor.present);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

    // Undo still works across the reconnection.
    await editor.undo();
    await editor.undo();
    await editor.undo();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.savedPresent);
  });

  test$('Undo on one device does not wipe what a second device changed in another card', async ({ page, user, db, openDeck, newDevice }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 5 });

    // Device A builds up some undo history.
    await editor.typeQuestion(0, 'A rewrote the first question');
    await editor.typeAnswer(1, 'A rewrote the second answer');
    await editor.move(3, 1);
    await waitSaved(page);

    // Device B changes a different card (the third) and syncs.
    const other = await newDevice(user, { route: `/flashcards/${deckId}/edit` });
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    const third = other.page.locator(`[data-card-id="${start.cards[2].id}"]`);
    await third.getByTestId('card-answer-input').fill('B rewrote the third answer');
    await third.getByTestId('card-answer-input').blur();
    await waitSaved(other.page);

    // A sees B's change arrive, in every step of its history.
    editor.applyEverywhere((deck) => {
      const card = deck.cards.find((entry) => entry.id === start.cards[2].id);
      if (card) card.answer = 'B rewrote the third answer';
    });
    await returnToTab(page);
    await editor.expectScreen('once B’s change has arrived');

    // A undoes everything it did. B's change stays.
    while (editor.timeline.canUndo) await editor.undo();
    await expect(page.locator(`[data-card-id="${start.cards[2].id}"]`).getByTestId('card-answer-input')).toHaveValue('B rewrote the third answer');
    await waitSaved(page);
    const undone: DeckState = structuredClone(start);
    undone.cards[2].answer = 'B rewrote the third answer';
    expect(editor.present).toEqual(undone);
    expect(await readServer(client, deckId)).toEqual(undone);
    expect(await readDatabase(db, deckId)).toEqual(undone);

    // B changes yet another card; A, without having seen it, redoes one of its own edits.
    const fifth = other.page.locator(`[data-card-id="${start.cards[4].id}"]`);
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(undone);
    await fifth.getByTestId('card-question-input').fill('B rewrote the fifth question');
    await fifth.getByTestId('card-question-input').blur();
    await waitSaved(other.page);
    await expect.poll(async () => (await readServer(client, deckId)).cards[4].question).toBe('B rewrote the fifth question');

    await page.getByTestId('edit-redo').click();
    editor.timeline.redo();
    editor.applyEverywhere((deck) => {
      const card = deck.cards.find((entry) => entry.id === start.cards[4].id);
      if (card) card.question = 'B rewrote the fifth question';
    });
    await waitSaved(page);
    await returnToTab(page);
    await editor.expectScreen('after A redid its edit and B’s second change arrived');
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect(editor.present.cards[0].question).toBe('A rewrote the first question');
    expect(editor.present.cards[2].answer).toBe('B rewrote the third answer');
    expect(editor.present.cards[4].question).toBe('B rewrote the fifth question');

    // And B ends up with the same deck.
    await returnToTab(other.page);
    await expect.poll(() => readScreen(other.page)).toEqual(editor.present);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);
    await expect(other.page.getByTestId('conflict-banner')).toHaveCount(0);
  });

  test$('unfinished rows are flagged and kept, never silently dropped; Done returns to the list', async ({ page, db, openDeck }) => {
    const { deckId, editor, start, client } = await openDeck({ cards: 2, name: 'Unfinished business' });

    // An empty new row says when it will be saved, and is not a card yet.
    const blankId = await editor.add();
    const blankRow = page.locator(`[data-card-id="${blankId}"]`);
    await expect(blankRow.getByText('Saved once you type')).toBeVisible();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);
    // It stays on screen, also across a reload.
    await page.reload();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await editor.expectScreen('after a reload with an empty row');
    await expect(blankRow.getByText('Saved once you type')).toBeVisible();

    // A question without an answer is saved as it is.
    await editor.typeQuestion(2, 'A question whose answer is still to come');
    await expect(blankRow.getByText('Saved once you type')).toHaveCount(0);
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(editor.present);
    expect((await readServer(client, deckId)).cards[2]).toEqual({ id: blankId, question: 'A question whose answer is still to come', answer: '' });

    // A deck must have a name: the editor says so and keeps the last one.
    await page.getByTestId('deck-name-input').fill('');
    await expect(page.getByRole('alert').filter({ hasText: 'A deck needs a name' })).toBeVisible();
    await expect(page.getByTestId('deck-name-input')).toHaveAttribute('aria-invalid', 'true');
    await page.getByTestId('deck-name-input').blur();
    await waitSaved(page);
    expect((await readServer(client, deckId)).name).toBe('Unfinished business');
    await page.getByTestId('deck-name-input').fill('Finished business');
    await expect(page.getByRole('alert').filter({ hasText: 'A deck needs a name' })).toHaveCount(0);
    await page.getByTestId('deck-name-input').blur();
    await waitSaved(page);
    expect((await readServer(client, deckId)).name).toBe('Finished business');

    // Another empty row, then Done.
    await page.getByTestId('edit-add-end').click();
    await expect(page.getByTestId('edit-row')).toHaveCount(4);
    await expect(page.getByTestId('edit-row').nth(3).getByText('Saved once you type')).toBeVisible();
    await page.getByTestId('edit-done').click();
    await expect(page).toHaveURL(/\/flashcards$/);
    const listed = page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`);
    await expect(listed.getByTestId('deck-name')).toHaveText('Finished business');
    await expect(listed.getByTestId('deck-card-count')).toHaveText('3 cards');

    await waitForSynced(page);
    const expected: DeckState = {
      name: 'Finished business',
      category: null,
      tags: [],
      cards: [...start.cards, { id: blankId, question: 'A question whose answer is still to come', answer: '' }],
    };
    expect(await readServer(client, deckId)).toEqual(expected);
    expect(await readDatabase(db, deckId)).toEqual(expected);

    // Opening the editor again shows the deck as saved, with a fresh history.
    await listed.getByTestId('card-edit').click();
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await expect.poll(() => readScreen(page)).toEqual(expected);
    await expect(page.getByTestId('edit-undo')).toBeDisabled();
    await expect(page.getByTestId('edit-redo')).toBeDisabled();
  });

  test$('a deck of 60 cards: add, remove, shuffle and undo are still exact', async ({ page, db, openDeck }) => {
    test$.setTimeout(150_000);
    const { deckId, editor, start, client } = await openDeck({ cards: 60, name: 'Sixty cards' });
    await expect(page.getByTestId('edit-row')).toHaveCount(60);

    await editor.add();
    await editor.typeQuestion(60, 'Card sixty-one');
    await editor.typeAnswer(60, 'Answer sixty-one');
    await editor.remove(29);
    await editor.remove(0);
    await editor.shuffle();
    await editor.move(58, -1);
    await editor.typeAnswer(30, 'Rewritten in the middle of a long deck');
    await editor.shuffle();
    await expect(page.getByTestId('edit-row')).toHaveCount(59);

    await waitSaved(page);
    const edited = structuredClone(editor.present);
    expect(await readServer(client, deckId)).toEqual(edited);
    expect(await readDatabase(db, deckId)).toEqual(edited);

    const steps = editor.timeline.past.length;
    expect(steps).toBe(9);
    for (let step = steps; step > 0; step -= 1) await editor.undo();
    expect(editor.present).toEqual(start);
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(start);
    expect(await readDatabase(db, deckId)).toEqual(start);

    for (let step = 0; step < steps; step += 1) await editor.redo();
    await waitSaved(page);
    expect(await readServer(client, deckId)).toEqual(edited);
    expect(await readDatabase(db, deckId)).toEqual(edited);
    await expect(page.getByTestId('conflict-banner')).toHaveCount(0);

    await page.getByTestId('edit-done').click();
    await expect(page).toHaveURL(/\/flashcards$/);
    await expect(page.locator(`[data-testid="deck-card"][data-deck-id="${deckId}"]`).getByTestId('deck-card-count')).toHaveText('59 cards');
  });
});
