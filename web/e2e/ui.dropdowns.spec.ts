import crypto from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect, generatePassword, waitForSynced, type ApiClient, type Db, type TestUser } from './support/fixtures';

/**
 * Dropdowns. Wherever the app lets a student choose from a list — creating a
 * quiz or a deck by hand, signing up, the profile, sharing, a quiz's tags —
 * the control is a real `<select>` drawn as a dropdown: a field with a
 * separate arrow compartment on its right. Everything is measured in the
 * browser, and every choice is followed to where it is saved.
 */

// ───────────────────────────── measuring tool that runs in the page ─────────────────────────────

interface DropdownAudit {
  /** How many `<select>` elements were looked at. */
  count: number;
  problems: string[];
}

interface DropdownTools {
  audit(selector?: string): DropdownAudit;
}

/** Installed in every page before it loads (see `prepare`). Self-contained: it runs in the browser. */
function installDropdownTools(): void {
  type Rgba = [number, number, number, number];
  const parseColor = (value: string): Rgba => {
    let match = value.match(/^rgba?\(([^)]+)\)$/);
    if (match) {
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [parts[0], parts[1], parts[2], parts[3] ?? 1];
    }
    match = value.match(/^color\(srgb ([^)]+)\)$/);
    if (match) {
      const parts = match[1].split(/[\s/]+/).filter(Boolean).map(Number);
      return [parts[0] * 255, parts[1] * 255, parts[2] * 255, parts[3] ?? 1];
    }
    return [0, 0, 0, 0];
  };
  const over = (top: Rgba, bottom: number[]): number[] => [0, 1, 2].map((index) => top[index] * top[3] + bottom[index] * (1 - top[3]));
  /** The opaque colour behind an element's content: its own background over everything behind it. */
  const backgroundOf = (element: Element): number[] => {
    const chain: Element[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) chain.unshift(node);
    return chain.reduce<number[]>((behind, layer) => over(parseColor(getComputedStyle(layer).backgroundColor), behind), [255, 255, 255]);
  };
  const luminance = (color: number[]): number => {
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2]);
  };
  const contrast = (a: number[], b: number[]): number => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
  };
  const px = (value: number): string => `${Math.round(value * 10) / 10}`;
  const canvas = document.createElement('canvas').getContext('2d');

  const audit = (selector = 'select'): DropdownAudit => {
    const problems: string[] = [];
    const selects = Array.from(document.querySelectorAll<HTMLSelectElement>(selector));
    const screen = document.documentElement.clientWidth;

    for (const select of selects) {
      const name = select.getAttribute('data-testid') || select.id || select.name || 'a dropdown';
      const say = (text: string) => problems.push(`${name}: ${text}`);
      if (select.tagName !== 'SELECT') {
        say(`is a <${select.tagName.toLowerCase()}>, not a <select>`);
        continue;
      }
      const wrapper = select.parentElement;
      if (!wrapper || !wrapper.hasAttribute('data-dropdown')) {
        say('is a bare <select>, not the app’s dropdown');
        continue;
      }
      const arrow = wrapper.querySelector<HTMLElement>(':scope > [data-dropdown-arrow]');
      if (!arrow) {
        say('has no arrow compartment');
        continue;
      }
      if (select.multiple || select.size > 1) say('is a list box, not a dropdown');
      if (select.options.length < 2) say(`offers only ${select.options.length} option(s)`);
      if (!(select.labels && select.labels.length > 0) && !select.getAttribute('aria-label') && !select.getAttribute('aria-labelledby')) say('has no label');
      if (!select.checkVisibility({ checkVisibilityCSS: true })) {
        say('is not visible');
        continue;
      }

      select.scrollIntoView({ block: 'center', inline: 'nearest' });
      const box = wrapper.getBoundingClientRect();
      const field = select.getBoundingClientRect();
      const compartment = arrow.getBoundingClientRect();
      const wrapperStyle = getComputedStyle(wrapper);
      const selectStyle = getComputedStyle(select);
      const arrowStyle = getComputedStyle(arrow);
      const inner = {
        left: box.left + parseFloat(wrapperStyle.borderLeftWidth),
        right: box.right - parseFloat(wrapperStyle.borderRightWidth),
        top: box.top + parseFloat(wrapperStyle.borderTopWidth),
        bottom: box.bottom - parseFloat(wrapperStyle.borderBottomWidth),
      };

      // A field with a frame, tall enough to tap, inside the screen.
      if (box.height < 40) say(`is only ${px(box.height)} px tall`);
      if (box.width < 120) say(`is only ${px(box.width)} px wide`);
      if (box.left < -0.5 || box.right > screen + 0.5) say(`sticks out of the screen: ${px(box.left)}–${px(box.right)} px of ${screen}`);
      if (parseFloat(wrapperStyle.borderTopWidth) < 1 || wrapperStyle.borderTopStyle === 'none') say('has no frame');
      else if (contrast(parseColor(wrapperStyle.borderTopColor).slice(0, 3), backgroundOf(wrapper.parentElement ?? wrapper)) < 1.5) say('has a frame that cannot be told from the page');

      // The arrow compartment: a real box at the right edge, as tall as the field.
      if (compartment.width < 32 || compartment.height < 32) say(`its arrow compartment is ${px(compartment.width)}×${px(compartment.height)} px`);
      if (Math.abs(compartment.right - inner.right) > 1) say(`its arrow compartment ends at ${px(compartment.right)} px, the field at ${px(inner.right)} px`);
      if (Math.abs(compartment.top - inner.top) > 1 || Math.abs(compartment.bottom - inner.bottom) > 1) say('its arrow compartment is not as tall as the field');
      if (compartment.left < inner.left + (inner.right - inner.left) / 2) say('its arrow compartment takes more than half of the field');
      if (arrowStyle.visibility !== 'visible' || parseFloat(arrowStyle.opacity) === 0 || arrowStyle.display === 'none') say('its arrow compartment is hidden');
      const icon = arrow.querySelector('svg');
      const iconBox = icon?.getBoundingClientRect();
      if (!icon || !iconBox || iconBox.width < 12 || iconBox.height < 12) say('its arrow compartment has no arrow in it');
      else {
        if (iconBox.left < compartment.left - 0.5 || iconBox.right > compartment.right + 0.5 || iconBox.top < compartment.top - 0.5 || iconBox.bottom > compartment.bottom + 0.5) {
          say('its arrow is not inside the arrow compartment');
        }
        // The arrow itself can be seen against its compartment.
        if (contrast(parseColor(getComputedStyle(icon).color).slice(0, 3), backgroundOf(arrow)) < 3) say('its arrow is too faint to see');
      }

      // Told apart from the field by a dividing line or by its own background.
      const fieldBackground = backgroundOf(wrapper);
      const divider = parseColor(arrowStyle.borderLeftColor);
      const dividerShows = parseFloat(arrowStyle.borderLeftWidth) >= 1 && arrowStyle.borderLeftStyle !== 'none' && divider[3] > 0;
      const dividerContrast = dividerShows ? contrast(over(divider, fieldBackground), fieldBackground) : 1;
      const backgroundContrast = contrast(backgroundOf(arrow), fieldBackground);
      if (dividerContrast < 1.5 && backgroundContrast < 1.2) {
        say(`its arrow compartment looks like the rest of the field (dividing line ${dividerContrast.toFixed(2)}:1, background ${backgroundContrast.toFixed(2)}:1)`);
      }

      // One arrow only, text clear of it, and the whole field — arrow included — opens the list.
      if (selectStyle.appearance !== 'none') say('also shows the browser’s own arrow');
      if (selectStyle.backgroundImage !== 'none') say('also draws an arrow as a background picture');
      if (parseFloat(selectStyle.paddingRight) < compartment.width) say('lets its text run under the arrow compartment');
      if (field.right < compartment.right - 1.5 || field.left > inner.left + 1.5) say('does not fill its frame');
      if (arrowStyle.pointerEvents !== 'none') say('its arrow compartment swallows clicks');
      const after = arrow.getBoundingClientRect();
      const hit = document.elementFromPoint(after.left + after.width / 2, after.top + after.height / 2);
      if (hit !== select) say(`a click on its arrow lands on <${hit?.tagName.toLowerCase() ?? 'nothing'}${hit?.getAttribute('data-testid') ? ` ${hit.getAttribute('data-testid')}` : ''}>`);

      // Readable: type of a sensible size, and every choice fits the field without being cut.
      if (parseFloat(selectStyle.fontSize) < 14) say(`uses ${selectStyle.fontSize} type`);
      if (canvas) {
        canvas.font = `${selectStyle.fontStyle} ${selectStyle.fontWeight} ${selectStyle.fontSize} ${selectStyle.fontFamily}`;
        const room = field.width - parseFloat(selectStyle.paddingLeft) - parseFloat(selectStyle.paddingRight);
        for (const option of Array.from(select.options)) {
          const text = (option.textContent ?? '').trim();
          const needed = canvas.measureText(text).width;
          if (needed > room + 1) say(`"${text}" needs ${px(needed)} px and the field has room for ${px(room)} px`);
        }
      }
    }
    return { count: selects.length, problems };
  };

  (window as unknown as { __dropdowns: DropdownTools }).__dropdowns = { audit };
}

async function prepare(page: Page, width?: number): Promise<void> {
  if (width) await page.setViewportSize({ width, height: width < 600 ? 740 : 900 });
  await page.addInitScript(installDropdownTools);
}

/**
 * Every `<select>` matching `selector` (default: all on the page) is the
 * styled dropdown, and there are exactly `count` of them.
 */
async function expectStyledDropdowns(page: Page, where: string, count: number, selector?: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect
    .poll(() => page.evaluate((chosen) => (window as unknown as { __dropdowns: DropdownTools }).__dropdowns.audit(chosen), selector), { message: `${where}: every dropdown is drawn as a dropdown` })
    .toEqual({ count, problems: [] });
}

/** No `<select>` anywhere on the page stands outside the styled wrapper (visible or not). */
async function expectNoBareSelect(page: Page, where: string): Promise<number> {
  const found = await page.evaluate(() =>
    Array.from(document.querySelectorAll('select')).map((select) => ({
      name: select.getAttribute('data-testid') || select.id || select.name || '(unnamed)',
      styled: !!select.parentElement?.hasAttribute('data-dropdown') && !!select.parentElement.querySelector(':scope > [data-dropdown-arrow]'),
    })),
  );
  expect(found.filter((entry) => !entry.styled).map((entry) => entry.name), `${where}: bare <select> elements`).toEqual([]);
  // Nothing else on the page pretends to be a dropdown either.
  expect(await page.locator('[role="combobox"]:not(select), [role="listbox"]:not(select)').count(), `${where}: home-made dropdowns`).toBe(0);
  return found.length;
}

/** The values a student can pick, in order. */
const enabledValues = (select: Locator): Promise<string[]> =>
  select.evaluate((element) => Array.from((element as HTMLSelectElement).options).filter((option) => !option.disabled).map((option) => option.value));

/**
 * Changes a dropdown with the keyboard alone: focus it and press an arrow key
 * `presses` times. Returns the value that must now be chosen.
 */
async function chooseWithKeyboard(select: Locator, key: 'ArrowDown' | 'ArrowUp', presses = 1): Promise<string> {
  const values = await enabledValues(select);
  const current = values.indexOf(await select.inputValue());
  // From a placeholder (not one of the choices) the first press lands on the first choice.
  const target = key === 'ArrowDown' ? Math.min(values.length - 1, current + presses) : Math.max(0, current - presses);
  expect(target, 'the keyboard has somewhere to go').not.toBe(current);
  await select.focus();
  await expect(select).toBeFocused();
  for (let press = 0; press < presses; press += 1) await select.press(key);
  await expect(select).toHaveValue(values[target]);
  return values[target];
}

/** Moves a dropdown to `value` with the arrow keys alone. */
async function keyboardTo(select: Locator, value: string): Promise<void> {
  const values = await enabledValues(select);
  const from = values.indexOf(await select.inputValue());
  const to = values.indexOf(value);
  expect(to, `"${value}" is one of the choices`).toBeGreaterThanOrEqual(0);
  expect(await chooseWithKeyboard(select, to > from ? 'ArrowDown' : 'ArrowUp', Math.abs(to - from))).toBe(value);
}

const serverQuiz = async (client: ApiClient, id: string) => {
  const quiz = (await client.quizzes()).find((entry) => entry.id === id);
  if (!quiz) throw new Error(`The server has no quiz ${id}`);
  return quiz;
};

const studentType = async (db: Db, email: string): Promise<string | null | undefined> =>
  (await db.one<{ student_type: string | null }>('SELECT p.student_type FROM "user" u JOIN profiles p ON p.id = u.uid WHERE lower(u.email) = lower($1)', [email]))?.student_type;

const QUIZ_QUESTIONS = [{ question: 'Seeded: 2 + 2 = ?', options: ['3', '4', '5', '6'], correctAnswer: 1 }];

// ───────────────────────────── the tests ─────────────────────────────

test.describe('dropdowns', () => {
  test('creating a quiz by hand: Difficulty and Category are dropdowns, and a choice made with the keyboard and one picked from the list are saved with the quiz', async ({
    page,
    user,
    api,
    db,
    signInAs,
  }) => {
    await prepare(page);
    await signInAs(page, user, { route: '/quiz/create/manual' });
    await expect(page.getByTestId('quiz-create-page')).toBeVisible();
    await expectStyledDropdowns(page, 'quiz creation', 2);

    const difficulty = page.getByTestId('quiz-difficulty-select');
    const category = page.getByTestId('quiz-category-select');
    await expect(page.getByLabel('Difficulty')).toHaveAttribute('data-testid', 'quiz-difficulty-select');
    await expect(page.getByLabel('Category')).toHaveAttribute('data-testid', 'quiz-category-select');
    expect(await enabledValues(difficulty)).toEqual(['', 'easy', 'medium', 'hard']);
    expect(await enabledValues(category)).toEqual(['', 'general', 'science', 'math', 'history', 'language', 'programming']);

    // Keyboard: one arrow key away from where it stands.
    await difficulty.selectOption('medium');
    const chosenDifficulty = await chooseWithKeyboard(difficulty, 'ArrowDown');
    expect(chosenDifficulty).toBe('hard');
    // Picked from the list.
    await category.selectOption({ label: 'History' });
    await expect(category).toHaveValue('history');
    await chooseWithKeyboard(category, 'ArrowUp', 2);
    await expect(category).toHaveValue('science');
    // Still dropdowns with a choice made.
    await expectStyledDropdowns(page, 'quiz creation, values chosen', 2);

    await page.getByTestId('quiz-title-input').fill('Dropdown quiz');
    const row = page.getByTestId('edit-row').first();
    await row.getByTestId('question-text-input').fill('Which dropdown was used?');
    const options = row.getByTestId('option-input');
    for (const [index, text] of ['This one', 'That one', 'Neither', 'Both'].entries()) await options.nth(index).fill(text);
    await page.getByTestId('create-quiz-save').click();

    await expect(page).toHaveURL(/\/quizzes$/);
    const card = page.getByTestId('quiz-card').filter({ hasText: 'Dropdown quiz' });
    await expect(card.getByTestId('card-difficulty')).toHaveText('Hard');
    await expect(card.getByTestId('card-category')).toHaveText('Science');

    await waitForSynced(page);
    const saved = (await api(user).quizzes()).find((quiz) => quiz.title === 'Dropdown quiz');
    expect(saved?.data.difficulty).toBe('hard');
    expect(saved?.data.category).toBe('science');
    expect(await db.one('SELECT difficulty, category FROM quizzes WHERE id = $1::uuid', [saved?.id])).toEqual({ difficulty: 'hard', category: 'science' });
  });

  test('creating flashcards by hand: Category is a dropdown, and the category chosen with the keyboard is the one the deck is saved with', async ({
    page,
    user,
    api,
    db,
    signInAs,
  }) => {
    await prepare(page);
    await signInAs(page, user, { route: '/flashcards/create/manual' });
    await expect(page.getByTestId('deck-create-page')).toBeVisible();
    await expectStyledDropdowns(page, 'deck creation', 1);

    const category = page.getByTestId('deck-category-select');
    await expect(page.getByLabel('Category')).toHaveAttribute('data-testid', 'deck-category-select');
    expect(await enabledValues(category)).toEqual(['general', 'science', 'math', 'history', 'language', 'programming']);
    await expect(category).toHaveValue('general');

    await category.selectOption('history');
    await expect(category).toHaveValue('history');
    expect(await chooseWithKeyboard(category, 'ArrowDown')).toBe('language');
    await expectStyledDropdowns(page, 'deck creation, value chosen', 1);

    await page.getByTestId('deck-name-input').fill('Dropdown deck');
    const row = page.getByTestId('create-row').first();
    await row.getByTestId('card-question-input').fill('Bonjour');
    await row.getByTestId('card-answer-input').fill('Hello');
    await page.getByTestId('create-deck-save').click();

    await expect(page).toHaveURL(/\/flashcards$/);
    const card = page.getByTestId('deck-card').filter({ hasText: 'Dropdown deck' });
    await expect(card.getByTestId('deck-category')).toHaveText('Language');

    await waitForSynced(page);
    const saved = (await api(user).decks()).find((deck) => deck.name === 'Dropdown deck');
    expect(saved?.data.category).toBe('language');
    expect(await db.one('SELECT category FROM flashcard_decks WHERE id = $1::uuid', [saved?.id])).toEqual({ category: 'language' });

    // The filter above the list is the same kind of dropdown, and it filters.
    await api(user).seedDeck({ name: 'Another deck', category: 'science', tags: ['exam', 'week 1'] });
    await page.reload();
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await expectStyledDropdowns(page, '/flashcards filters', 2);
    const byCategory = page.getByTestId('deck-filter-category');
    const byTag = page.getByTestId('deck-filter-tag');
    await byCategory.selectOption({ label: 'Language' });
    await expect(page.getByTestId('deck-name')).toHaveText(['Dropdown deck']);
    await keyboardTo(byCategory, 'science');
    await expect(page.getByTestId('deck-name')).toHaveText(['Another deck']);
    await keyboardTo(byCategory, '');
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
    await keyboardTo(byTag, 'exam');
    await expect(page.getByTestId('deck-name')).toHaveText(['Another deck']);
    await keyboardTo(byTag, '');
    await expect(page.getByTestId('deck-card')).toHaveCount(2);
  });

  test('signing up: the study level is a dropdown, also while it shows its hint and while it is marked as missing, and the level chosen with the keyboard is saved on the new account', async ({
    page,
    db,
    guard,
  }) => {
    // A new account is on the free plan: the server answers its feature requests with 402.
    guard.allow('402 (Payment Required)');
    await prepare(page);
    await page.goto('/auth/register');
    await expect(page.getByTestId('register-form')).toBeVisible();

    const level = page.getByTestId('register-study-level');
    await expect(page.getByLabel('I am a...')).toHaveAttribute('data-testid', 'register-study-level');
    // Nothing chosen yet: the hint shows, and it is not itself a choice.
    await expect(level).toHaveValue('');
    expect(await level.evaluate((element) => (element as HTMLSelectElement).selectedOptions[0].textContent)).toBe('Select your level');
    expect(await enabledValues(level)).toEqual(['elementary', 'middle_school', 'high_school', 'college', 'adult']);
    await expectStyledDropdowns(page, 'sign-up', 1);
    expect(await expectNoBareSelect(page, 'sign-up')).toBe(1);

    // Sent without a level: it is asked for, the dropdown is marked, and it is still a dropdown.
    const email = `e2e-dropdown-${crypto.randomBytes(6).toString('hex')}@example.com`;
    const password = generatePassword();
    await page.getByTestId('register-name').fill('Dana Dropdown');
    await page.getByTestId('register-email').fill(email);
    await page.getByTestId('register-password').fill(password);
    await page.getByTestId('register-confirm-password').fill(password);
    await page.getByTestId('register-terms').check();
    await page.getByTestId('register-submit').click();
    await expect(page.getByText('Please select a student type')).toBeVisible();
    await expect(level).toHaveAttribute('aria-invalid', 'true');
    await expect(page).toHaveURL(/\/auth\/register$/);
    await expectStyledDropdowns(page, 'sign-up, level missing', 1);
    expect(await db.query('SELECT 1 FROM "user" WHERE lower(email) = lower($1)', [email])).toHaveLength(0);

    // Picked from the list, then changed with the keyboard: the keyboard's choice is the one that counts.
    await level.selectOption({ label: 'Middle School' });
    await expect(level).toHaveValue('middle_school');
    expect(await chooseWithKeyboard(level, 'ArrowDown', 3)).toBe('adult');
    await expect(page.getByText('Please select a student type')).toHaveCount(0);
    await expectStyledDropdowns(page, 'sign-up, level chosen', 1);

    const signUp = page.waitForRequest((request) => request.url().endsWith('/api/auth/sign-up/email') && request.method() === 'POST');
    await page.getByTestId('register-submit').click();
    expect(((await signUp).postDataJSON() as { studentType?: string }).studentType).toBe('adult');
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect.poll(() => studentType(db, email)).toBe('adult');
  });

  test('profile: the student type is a dropdown, locked until Edit Profile, and a new type chosen by keyboard or from the list is saved to the account', async ({
    page,
    user,
    db,
    signInAs,
  }) => {
    await prepare(page);
    await signInAs(page, user, { route: '/profile' });
    await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();

    const type = page.getByTestId('profile-student-type');
    await expect(page.getByLabel('Student Type')).toHaveAttribute('data-testid', 'profile-student-type');
    const before = await studentType(db, user.email);
    await expect(type).toHaveValue(before ?? 'high_school');
    await expect(type).toBeDisabled();
    // Locked, it is still drawn as a dropdown (a click on a disabled control lands nowhere, so only the look is checked).
    const locked = await page.evaluate(() => (window as unknown as { __dropdowns: DropdownTools }).__dropdowns.audit());
    expect(locked.count).toBe(1);
    expect(locked.problems.filter((problem) => !problem.includes('a click on its arrow'))).toEqual([]);

    await page.getByRole('button', { name: 'Edit Profile' }).click();
    await expect(type).toBeEnabled();
    await expectStyledDropdowns(page, 'profile, editing', 1);
    expect(await enabledValues(type)).toEqual(['elementary', 'middle_school', 'high_school', 'college', 'adult']);

    // Keyboard.
    const byKeyboard = await chooseWithKeyboard(type, 'ArrowDown');
    expect(byKeyboard).not.toBe(before);
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect(page.locator('#_rht_toaster [role="status"]').filter({ hasText: 'Profile updated successfully' })).toBeVisible();
    await expect(type).toBeDisabled();
    await expect(type).toHaveValue(byKeyboard);
    expect(await studentType(db, user.email)).toBe(byKeyboard);

    // Picked from the list.
    await page.getByRole('button', { name: 'Edit Profile' }).click();
    await type.selectOption({ label: 'Elementary' });
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect(type).toBeDisabled();
    await expect.poll(() => studentType(db, user.email)).toBe('elementary');

    // A choice that is cancelled is not saved, and the dropdown goes back.
    await page.getByRole('button', { name: 'Edit Profile' }).click();
    await type.selectOption('college');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(type).toHaveValue('elementary');
    expect(await studentType(db, user.email)).toBe('elementary');

    // It is still there after a reload.
    await page.reload();
    await expect(page.getByTestId('profile-student-type')).toHaveValue('elementary');
    expect(await expectNoBareSelect(page, 'profile')).toBe(1);
  });

  test('sharing: "Expires after" is a dropdown, and the link is made with the expiry chosen — by keyboard for a deck, from the list for a quiz', async ({
    page,
    user,
    api,
    db,
    signInAs,
  }) => {
    const client = api(user);
    const deck = await client.seedDeck({ name: 'Shared deck' });
    const quiz = await client.seedQuiz({ title: 'Shared quiz', questions: QUIZ_QUESTIONS });
    await prepare(page);
    await signInAs(page, user, { route: '/flashcards' });

    const expiry = page.getByTestId('share-expires');
    const link = (contentId: string) =>
      db.one<{ expires_in: number | null; expires_at: string | null; made_at: string }>(
        `SELECT (settings->>'expiresIn')::int AS expires_in, expires_at::text AS expires_at, created_at::text AS made_at FROM shareable_links WHERE content_id = $1`,
        [contentId],
      );

    // A deck, expiry chosen with the keyboard: one week → one day.
    await page.getByTestId('deck-card').getByTestId('deck-menu').click();
    await page.getByTestId('deck-menu-share').click();
    await expect(page.getByRole('heading', { name: 'Share Shared deck' })).toBeVisible();
    await expect(page.getByLabel('Expires after')).toHaveAttribute('data-testid', 'share-expires');
    await expectStyledDropdowns(page, 'sharing a deck', 1, '#share-expires');
    await expect(expiry).toHaveValue('168');
    expect(await expiry.locator('option').allTextContents()).toEqual(['1 hour', '1 day', '1 week', '1 month', 'Never']);
    expect(await chooseWithKeyboard(expiry, 'ArrowUp')).toBe('24');
    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await expect(page.locator('#_rht_toaster [role="status"]').filter({ hasText: 'Share link created!' })).toBeVisible();
    const deckLink = await link(deck.id);
    expect(deckLink?.expires_in).toBe(24);
    const hours = (new Date(deckLink?.expires_at ?? 0).getTime() - new Date(deckLink?.made_at ?? 0).getTime()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(expiry).toHaveCount(0);

    // A quiz, expiry picked from the list: never.
    await page.goto('/quizzes');
    await page.getByTestId('quiz-card').getByTestId('card-menu').click();
    await page.getByRole('menuitem', { name: 'Share' }).click();
    await expect(page.getByRole('heading', { name: 'Share Shared quiz' })).toBeVisible();
    await expectStyledDropdowns(page, 'sharing a quiz', 1, '#share-expires');
    await expiry.selectOption({ label: 'Never' });
    await expect(expiry).toHaveValue('0');
    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await expect(page.locator('#_rht_toaster [role="status"]').filter({ hasText: 'Share link created!' })).toBeVisible();
    const quizLink = await link(quiz.id);
    expect(quizLink?.expires_in ?? null).toBeNull();
    expect(quizLink?.expires_at).toBeNull();
  });

  test('a quiz’s "Tags and category" dialog: Category and Difficulty are dropdowns, and what is chosen — by keyboard and from the list — is saved on the quiz', async ({
    page,
    user,
    api,
    db,
    signInAs,
  }) => {
    const client = api(user);
    const quiz = await client.seedQuiz({ title: 'Tagged quiz', questions: QUIZ_QUESTIONS });
    await prepare(page);
    await signInAs(page, user, { route: '/quizzes' });

    const card = page.getByTestId('quiz-card');
    await expect(card.getByTestId('card-category')).toHaveCount(0);
    await card.getByTestId('card-menu').click();
    await page.getByRole('menuitem', { name: 'Edit Tags' }).click();
    const dialog = page.getByTestId('quiz-tags-dialog');
    await expect(dialog).toBeVisible();
    await expectStyledDropdowns(page, 'tags dialog', 2, '[data-testid="quiz-tags-dialog"] select');

    const category = dialog.getByTestId('tags-category-select');
    const difficulty = dialog.getByTestId('tags-difficulty-select');
    await expect(dialog.getByLabel('Category')).toHaveAttribute('data-testid', 'tags-category-select');
    await expect(dialog.getByLabel('Difficulty')).toHaveAttribute('data-testid', 'tags-difficulty-select');
    await expect(category).toHaveValue('');
    await expect(difficulty).toHaveValue('');
    expect(await category.evaluate((element) => (element as HTMLSelectElement).selectedOptions[0].textContent)).toBe('No category');

    expect(await chooseWithKeyboard(category, 'ArrowDown', 3)).toBe('math');
    await difficulty.selectOption({ label: 'Easy' });
    await expect(difficulty).toHaveValue('easy');
    await dialog.getByTestId('tags-input').fill('algebra');
    await dialog.getByTestId('tags-input').press('Enter');
    await expectStyledDropdowns(page, 'tags dialog, values chosen', 2, '[data-testid="quiz-tags-dialog"] select');
    await dialog.getByTestId('tags-save').click();
    await expect(dialog).toHaveCount(0);

    await expect(card.getByTestId('card-category')).toHaveText('Math');
    await expect(card.getByTestId('card-difficulty')).toHaveText('Easy');
    await waitForSynced(page);
    const saved = await serverQuiz(client, quiz.id);
    expect({ category: saved.data.category, difficulty: saved.data.difficulty, tags: saved.data.tags }).toEqual({ category: 'math', difficulty: 'easy', tags: ['algebra'] });
    expect(await db.one('SELECT category, difficulty, tags FROM quizzes WHERE id = $1::uuid', [quiz.id])).toEqual({ category: 'math', difficulty: 'easy', tags: ['algebra'] });

    // Opened again, the dialog shows what was saved; the filters above the list are dropdowns too, and they filter.
    await card.getByTestId('card-menu').click();
    await page.getByRole('menuitem', { name: 'Edit Tags' }).click();
    await expect(category).toHaveValue('math');
    await expect(difficulty).toHaveValue('easy');
    // Back to "none" with the keyboard: that is saved as well.
    expect(await chooseWithKeyboard(difficulty, 'ArrowUp')).toBe('');
    await dialog.getByTestId('tags-save').click();
    await expect(dialog).toHaveCount(0);
    await expect(card.getByTestId('card-difficulty')).toHaveCount(0);
    await waitForSynced(page);
    expect((await serverQuiz(client, quiz.id)).data.difficulty ?? null).toBeNull();

    await client.seedQuiz({ title: 'Plain quiz', questions: QUIZ_QUESTIONS });
    await page.reload();
    await expect(page.getByTestId('quiz-card')).toHaveCount(2);
    await expectStyledDropdowns(page, '/quizzes filters', 2);
    await page.getByTestId('quiz-filter-category').selectOption('math');
    await expect(page.getByTestId('card-title')).toHaveText(['Tagged quiz']);
  });

  test('the deck and quiz editors: their dropdowns are drawn the same way, and a category changed with the keyboard reaches the server', async ({
    page,
    user,
    api,
    signInAs,
  }) => {
    const client = api(user);
    const deck = await client.seedDeck({ name: 'Edited deck', category: 'science' });
    const quiz = await client.seedQuiz({ title: 'Edited quiz', questions: QUIZ_QUESTIONS });
    await prepare(page);
    await signInAs(page, user, { route: `/flashcards/${deck.id}/edit` });
    await expect(page.getByTestId('deck-edit-page')).toBeVisible();
    await expectStyledDropdowns(page, 'deck editor', 1);
    const deckCategory = page.getByTestId('deck-category-select');
    await expect(deckCategory).toHaveValue('science');
    expect(await chooseWithKeyboard(deckCategory, 'ArrowDown')).toBe('math');
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(page);
    expect((await client.decks()).find((entry) => entry.id === deck.id)?.data.category).toBe('math');

    await page.goto(`/quiz/${quiz.id}/edit`);
    await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
    await expectStyledDropdowns(page, 'quiz editor', 2);
    expect(await chooseWithKeyboard(page.getByTestId('quiz-category-select'), 'ArrowDown', 2)).toBe('science');
    await page.getByTestId('quiz-difficulty-select').selectOption('medium');
    await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
    await waitForSynced(page);
    const saved = await serverQuiz(client, quiz.id);
    expect({ category: saved.data.category, difficulty: saved.data.difficulty }).toEqual({ category: 'science', difficulty: 'medium' });
  });
});

// ───────────────────────────── every page, both themes, the narrowest screen ─────────────────────────────

interface Seeded {
  deckId: string;
  quizId: string;
}

async function seedOne(client: ApiClient): Promise<Seeded> {
  const deck = await client.seedDeck({ name: 'Biology', category: 'science', tags: ['exam'] });
  // A quiz that has a category and a difficulty, so the filters above the list have something to offer.
  const quizId = crypto.randomUUID();
  const [stored] = await client.push([
    {
      kind: 'put',
      entity: 'quiz',
      id: quizId,
      patch: {
        title: 'Heart basics',
        description: null,
        questions: QUIZ_QUESTIONS.map((question) => ({ ...question, explanation: '', id: crypto.randomUUID() })),
        tags: ['exam'],
        category: 'science',
        difficulty: 'easy',
        sourceType: 'manual',
        createdAt: new Date().toISOString(),
      },
    },
  ]);
  expect(stored.status, 'the quiz was stored').toBe('applied');
  return { deckId: deck.id, quizId };
}

/**
 * Goes to every place in the signed-in app that has a dropdown (and the pages
 * that have none), and hands each to `check` with the number of dropdowns
 * that must be there and, inside a dialog, which ones to look at.
 */
async function visitEveryDropdown(page: Page, seeded: Seeded, check: (where: string, count: number, selector?: string) => Promise<void>): Promise<void> {
  await page.goto('/dashboard');
  await expect(page.getByTestId('dashboard-page')).toBeVisible();
  await check('dashboard', 0);

  await page.goto('/flashcards');
  await expect(page.getByTestId('deck-card')).toHaveCount(1);
  await check('/flashcards', 2);
  await page.getByTestId('deck-card').getByTestId('deck-menu').click();
  await page.getByTestId('deck-menu-share').click();
  await expect(page.getByTestId('share-expires')).toBeVisible();
  await check('the sharing dialog', 1, '#share-expires');
  await page.getByRole('button', { name: 'Close' }).click();

  await page.goto('/quizzes');
  await expect(page.getByTestId('quiz-card')).toHaveCount(1);
  await check('/quizzes', 2);
  await page.getByTestId('quiz-card').getByTestId('card-menu').click();
  await page.getByRole('menuitem', { name: 'Edit Tags' }).click();
  await expect(page.getByTestId('quiz-tags-dialog')).toBeVisible();
  await check('the quiz tags dialog', 2, '[data-testid="quiz-tags-dialog"] select');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('quiz-tags-dialog')).toHaveCount(0);

  await page.goto('/flashcards/create/manual');
  await expect(page.getByTestId('deck-create-page')).toBeVisible();
  await check('deck creation', 1);
  await page.goto('/quiz/create/manual');
  await expect(page.getByTestId('quiz-create-page')).toBeVisible();
  await check('quiz creation', 2);
  await page.goto(`/flashcards/${seeded.deckId}/edit`);
  await expect(page.getByTestId('deck-edit-page')).toBeVisible();
  await check('the deck editor', 1);
  await page.goto(`/quiz/${seeded.quizId}/edit`);
  await expect(page.getByTestId('quiz-edit-page')).toBeVisible();
  await check('the quiz editor', 2);

  await page.goto('/profile');
  await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Profile' }).click();
  await expect(page.getByTestId('profile-student-type')).toBeEnabled();
  await check('the profile', 1);

  await page.goto('/settings');
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await check('settings', 0);
  await page.goto(`/flashcards/${seeded.deckId}/study`);
  await expect(page.getByTestId('study-session')).toBeVisible();
  await check('the study page', 0);
  await page.goto(`/quiz/${seeded.quizId}/take`);
  await expect(page.getByTestId('quiz-take-page')).toBeVisible();
  await check('the quiz', 0);
}

const signUpDropdown = async (page: Page, where: string): Promise<void> => {
  await page.goto('/auth/register');
  await expect(page.getByTestId('register-form')).toBeVisible();
  await expectStyledDropdowns(page, where, 1);
  expect(await expectNoBareSelect(page, where)).toBe(1);
};

async function sweep(page: Page, user: TestUser, seeded: Seeded, signInAs: (target: Page, user: TestUser, options?: { route?: string }) => Promise<unknown>, label: string): Promise<void> {
  let dropdowns = 0;
  await signInAs(page, user, { route: '/dashboard' });
  await visitEveryDropdown(page, seeded, async (where, count, selector) => {
    await expectStyledDropdowns(page, `${label}${where}`, count, selector);
    // The whole page, dialogs and what is behind them included.
    await expectNoBareSelect(page, `${label}${where}`);
    dropdowns += count;
  });
  expect(dropdowns).toBe(14);
}

test.describe('dropdowns everywhere', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test(`no page has a bare <select>, and every dropdown has its arrow compartment, in the ${scheme} theme`, async ({ page, user, api, signInAs }) => {
      test.setTimeout(120_000);
      const seeded = await seedOne(api(user));
      await page.emulateMedia({ colorScheme: scheme });
      await prepare(page);
      // Signed out first: the sign-up form.
      await signUpDropdown(page, `${scheme} sign-up`);
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark');
      await sweep(page, user, seeded, signInAs, `${scheme} `);
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark');
    });
  }

  test('at 320 px no dropdown overflows its page or dialog, and every choice still fits its field', async ({ page, user, api, signInAs }) => {
    test.setTimeout(120_000);
    const seeded = await seedOne(api(user));
    await prepare(page, 320);
    await signUpDropdown(page, '320 px sign-up');

    const insideItsBox = async (where: string): Promise<void> => {
      const problems = await page.evaluate(() => {
        const found: string[] = [];
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth) found.push(`the page is ${root.scrollWidth} px wide in a ${root.clientWidth} px screen`);
        for (const wrapper of Array.from(document.querySelectorAll<HTMLElement>('[data-dropdown]'))) {
          const select = wrapper.querySelector('select');
          const name = select?.getAttribute('data-testid') || select?.id || 'a dropdown';
          const box = wrapper.getBoundingClientRect();
          if (box.width === 0) continue;
          if (box.left < -0.5 || box.right > root.clientWidth + 0.5) found.push(`${name} spans ${Math.round(box.left)}–${Math.round(box.right)} px of ${root.clientWidth}`);
          // Inside the card, form or dialog that holds it.
          const holder = wrapper.closest('form, [role="dialog"], section, article, main') ?? document.body;
          const outer = holder.getBoundingClientRect();
          if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) found.push(`${name} sticks out of the <${holder.tagName.toLowerCase()}> that holds it`);
          if (wrapper.scrollWidth > wrapper.clientWidth + 1) found.push(`${name}: its contents are wider than its frame`);
          // Its label is next to it, not cut off.
          const label = select?.labels?.[0];
          if (label) {
            const labelBox = label.getBoundingClientRect();
            if (labelBox.right > root.clientWidth + 0.5 || labelBox.left < -0.5) found.push(`${name}: its label is cut off by the screen`);
            if (labelBox.bottom > box.top + 0.5 && labelBox.right > box.left + 0.5 && labelBox.left < box.right - 0.5 && labelBox.top < box.bottom - 0.5) found.push(`${name}: its label overlaps it`);
          }
        }
        return found;
      });
      expect(problems, where).toEqual([]);
    };
    await insideItsBox('320 px sign-up');

    await sweep(page, user, seeded, signInAs, '320 px ');
    // Once more over the same places, for what the sweep's own check does not look at: frames, labels, sideways scroll.
    await visitEveryDropdown(page, seeded, (where) => insideItsBox(`320 px ${where}`));
  });
});
