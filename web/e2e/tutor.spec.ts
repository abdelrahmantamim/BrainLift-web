import crypto from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, waitForDraft, type Db, type TestUser } from './support/fixtures';

// The width sweeps resize the window dozens of times; the machine is shared with other suites.
test.describe.configure({ timeout: 180_000 });

/** Below this width of the Tutor section itself the history lives behind the burger. */
const BREAKPOINT = 768;
/** The navigation sidebar exists from this viewport width up. */
const SIDEBAR_FROM = 1024;

type Sidebar = 'none' | 'collapsed' | 'expanded';
type Layout = 'drawer' | 'panel';

interface Measurement {
  /** Width of the Tutor section's own box, as laid out. */
  width: number;
  /** What the section says it is doing. */
  layout: string | null;
  burger: boolean;
  panel: boolean;
  drawerOpen: boolean;
}

const layoutFor = (width: number): Layout => (width >= BREAKPOINT ? 'panel' : 'drawer');

/** What the Tutor section looks like right now, read in one go so the numbers belong together. */
async function measure(page: Page): Promise<Measurement> {
  return page.evaluate(() => {
    const section = document.querySelector<HTMLElement>('[data-testid="tutor-section"]');
    const shown = (testId: string) => {
      const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      return !!element && element.getClientRects().length > 0;
    };
    return {
      width: section ? section.getBoundingClientRect().width : -1,
      layout: section ? section.getAttribute('data-layout') : null,
      burger: shown('tutor-history-toggle'),
      panel: shown('tutor-history-panel'),
      drawerOpen: shown('tutor-history-drawer'),
    };
  });
}

/**
 * Puts the window at `viewportWidth` with the navigation sidebar in the given
 * state, waits until the page has finished rearranging itself (the sidebar
 * slides for 300 ms), and returns what the Tutor section then measures.
 */
async function arrange(page: Page, viewportWidth: number, sidebar: Sidebar, height = 800): Promise<Measurement> {
  if (sidebar !== 'none' && viewportWidth < SIDEBAR_FROM) throw new Error(`There is no sidebar below ${SIDEBAR_FROM}px`);
  if (sidebar === 'none' && viewportWidth >= SIDEBAR_FROM) throw new Error(`The sidebar is always present from ${SIDEBAR_FROM}px`);
  await page.setViewportSize({ width: viewportWidth, height });

  const toggle = page.getByTestId('sidebar-toggle');
  if (sidebar === 'none') {
    await expect(toggle).toHaveCount(0);
  } else {
    await expect(toggle).toBeVisible();
    const wanted = sidebar === 'expanded' ? 'true' : 'false';
    if ((await toggle.getAttribute('aria-expanded')) !== wanted) await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', wanted);
  }

  // The content area has reached its final offset: nothing is still sliding.
  const offset = sidebar === 'expanded' ? '256px' : sidebar === 'collapsed' ? '80px' : '0px';
  await expect(page.locator('main')).toHaveCSS('padding-left', offset);
  await expect.poll(() => page.evaluate(() => window.innerWidth), { message: 'the window has its new width' }).toBe(viewportWidth);

  // The section has been given its width, and the Tutor has reacted to it.
  let last: Measurement | null = null;
  await expect
    .poll(
      async () => {
        const first = await measure(page);
        const second = await measure(page);
        last = second;
        if (first.width !== second.width || first.layout !== second.layout) return 'still changing';
        if (second.width <= 0) return 'not measured';
        if (second.layout !== layoutFor(second.width)) return `width ${second.width} but layout "${second.layout}"`;
        return 'settled';
      },
      { message: `the Tutor settles at viewport ${viewportWidth}px with the sidebar ${sidebar}`, intervals: [50, 100, 100, 200] },
    )
    .toBe('settled');
  return last as unknown as Measurement;
}

/** Asserts that what is on screen is exactly the arrangement the section's width calls for. */
async function expectArrangement(page: Page, measured: Measurement, where: string): Promise<void> {
  const expected = layoutFor(measured.width);
  expect(measured.layout, `${where}: the section is ${measured.width}px wide`).toBe(expected);
  if (expected === 'drawer') {
    expect(measured.burger, `${where}: burger button`).toBe(true);
    expect(measured.panel, `${where}: side panel`).toBe(false);
    await expect(page.getByTestId('tutor-history-toggle')).toBeVisible();
    await expect(page.getByTestId('tutor-history-panel')).toHaveCount(0);
  } else {
    expect(measured.burger, `${where}: burger button`).toBe(false);
    expect(measured.panel, `${where}: side panel`).toBe(true);
    await expect(page.getByTestId('tutor-history-panel')).toBeVisible();
    await expect(page.getByTestId('tutor-history-toggle')).toHaveCount(0);
  }
  // The conversation itself is always there.
  await expect(page.getByTestId('tutor-conversation')).toBeVisible();
  await expect(page.getByTestId('tutor-input')).toBeVisible();
}

interface SeededConversation {
  id: string;
  title: string;
  question: string;
  answer: string;
}

/** A finished conversation in the database, as the Tutor leaves one behind. */
async function seedConversation(db: Db, user: TestUser, input: { title: string; question: string; answer: string; minutesAgo: number }): Promise<SeededConversation> {
  const id = crypto.randomUUID();
  const at = (offsetSeconds: number) => new Date(Date.now() - input.minutesAgo * 60_000 + offsetSeconds * 1000).toISOString();
  await db.query('INSERT INTO study_sessions (id, user_id, title, subject, created_at, updated_at) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $5)', [
    id,
    user.id,
    input.title,
    'General',
    at(0),
  ]);
  await db.query(
    `INSERT INTO chat_conversations (user_id, session_id, message_id, role, content, created_at)
     VALUES ($1::uuid, $2::uuid, $3, 'user', $4, $5), ($1::uuid, $2::uuid, $6, 'assistant', $7, $8)`,
    [user.id, id, `msg-${crypto.randomUUID()}`, input.question, at(1), `msg-${crypto.randomUUID()}`, input.answer, at(2)],
  );
  return { id, title: input.title, question: input.question, answer: input.answer };
}

const ERROR_TEXT = 'An error occurred';
const TOASTS = '#_rht_toaster [role="status"]';

test.describe('Tutor: where the conversation history sits', () => {
  test('the history is a burger menu below 768 px of SECTION width and a side panel from 768 px, whatever the window and sidebar are', async ({ signedInPage: page }) => {
    test.setTimeout(180_000);
    await page.goto('/chat');
    await expect(page.getByTestId('tutor-section')).toBeVisible();

    const cases: Array<{ viewport: number; sidebar: Sidebar }> = [
      { viewport: 360, sidebar: 'none' },
      { viewport: 600, sidebar: 'none' },
      { viewport: 767, sidebar: 'none' },
      { viewport: 800, sidebar: 'none' },
      { viewport: 1000, sidebar: 'none' },
      { viewport: 1023, sidebar: 'none' },
      { viewport: 1024, sidebar: 'expanded' },
      { viewport: 1024, sidebar: 'collapsed' },
      { viewport: 1100, sidebar: 'expanded' },
      { viewport: 1100, sidebar: 'collapsed' },
      { viewport: 1280, sidebar: 'expanded' },
      { viewport: 1280, sidebar: 'collapsed' },
      { viewport: 1600, sidebar: 'expanded' },
      { viewport: 1600, sidebar: 'collapsed' },
    ];

    const seen: Array<{ viewport: number; sidebar: Sidebar; width: number; layout: Layout }> = [];
    for (const { viewport, sidebar } of cases) {
      const measured = await arrange(page, viewport, sidebar);
      const where = `viewport ${viewport}px, sidebar ${sidebar}`;
      await expectArrangement(page, measured, where);
      // The section really is the page area beside the sidebar, never the whole window.
      expect(measured.width, where).toBeLessThan(viewport);
      expect(measured.width, where).toBeGreaterThan(viewport - 256 - 64);
      seen.push({ viewport, sidebar, width: measured.width, layout: layoutFor(measured.width) });
    }
    const at = (viewport: number, sidebar: Sidebar) => seen.find((row) => row.viewport === viewport && row.sidebar === sidebar)!;

    // Both arrangements were really exercised.
    expect(seen.filter((row) => row.layout === 'drawer').length).toBeGreaterThanOrEqual(4);
    expect(seen.filter((row) => row.layout === 'panel').length).toBeGreaterThanOrEqual(4);

    // The window is 1024 px wide — well over 768 — but with the sidebar open the
    // Tutor has less than 768 px, so the history is in the burger menu …
    expect(at(1024, 'expanded').width).toBeLessThan(BREAKPOINT);
    expect(at(1024, 'expanded').layout).toBe('drawer');
    // … and collapsing the sidebar, with the window untouched, gives it the room for the panel.
    expect(at(1024, 'collapsed').width).toBeGreaterThanOrEqual(BREAKPOINT);
    expect(at(1024, 'collapsed').layout).toBe('panel');

    // A narrower window (800 px, no sidebar) has the panel while the wider one (1024 px, sidebar open) does not:
    // the window width alone cannot explain the arrangement, the section width does.
    expect(at(800, 'none').layout).toBe('panel');
    expect(at(800, 'none').width).toBeGreaterThan(at(1024, 'expanded').width);
    expect(at(767, 'none').layout).toBe('drawer');
    expect(at(360, 'none').layout).toBe('drawer');
    expect(at(1600, 'expanded').layout).toBe('panel');
  });

  test('the switch happens exactly between 767 and 768 px of section width, in both directions and with or without the sidebar', async ({ signedInPage: page }) => {
    test.setTimeout(180_000);
    await page.goto('/chat');
    await expect(page.getByTestId('tutor-section')).toBeVisible();

    // What the student has typed must survive every rearrangement.
    const typed = 'Half a question about photosynthesis';
    await page.getByTestId('tutor-input').fill(typed);

    /** Steps the window one pixel at a time through a range that contains the threshold. */
    const sweep = async (from: number, to: number, sidebar: Sidebar) => {
      const rows: Array<{ viewport: number; width: number; layout: Layout }> = [];
      const step = from <= to ? 1 : -1;
      for (let viewport = from; viewport !== to + step; viewport += step) {
        const measured = await arrange(page, viewport, sidebar);
        await expectArrangement(page, measured, `viewport ${viewport}px, sidebar ${sidebar}`);
        rows.push({ viewport, width: measured.width, layout: layoutFor(measured.width) });
      }
      return rows;
    };

    const expectExactThreshold = (rows: Array<{ viewport: number; width: number; layout: Layout }>, label: string) => {
      const byWidth = new Map(rows.map((row) => [row.width, row.layout]));
      // One window pixel is one section pixel, so both sides of the threshold were measured.
      expect([...byWidth.keys()], `${label}: widths measured`).toEqual(expect.arrayContaining([BREAKPOINT - 2, BREAKPOINT - 1, BREAKPOINT, BREAKPOINT + 1]));
      expect(byWidth.get(BREAKPOINT - 1), `${label}: 767px`).toBe('drawer');
      expect(byWidth.get(BREAKPOINT), `${label}: 768px`).toBe('panel');
      for (const row of rows) expect(row.layout, `${label}: section ${row.width}px (viewport ${row.viewport}px)`).toBe(row.width < BREAKPOINT ? 'drawer' : 'panel');
      // Exactly one switch across the whole sweep.
      const switches = rows.filter((row, index) => index > 0 && row.layout !== rows[index - 1].layout).length;
      expect(switches, `${label}: number of switches`).toBe(1);
    };

    // No sidebar: find the window width at which the section is 768 px, then sweep around it.
    const plain = await arrange(page, 800, 'none');
    const plainThreshold = 800 + (BREAKPOINT - plain.width);
    expect(plainThreshold).toBeLessThan(SIDEBAR_FROM - 8);
    const growing = await sweep(plainThreshold - 8, plainThreshold + 8, 'none');
    expectExactThreshold(growing, 'window growing, no sidebar');
    expect(growing.find((row) => row.width === BREAKPOINT)!.viewport).toBe(plainThreshold);
    const shrinking = await sweep(plainThreshold + 8, plainThreshold - 8, 'none');
    expectExactThreshold(shrinking, 'window shrinking, no sidebar');

    // Sidebar open: the same section widths need a much wider window.
    const beside = await arrange(page, 1100, 'expanded');
    const besideThreshold = 1100 + (BREAKPOINT - beside.width);
    expect(besideThreshold).toBeGreaterThan(SIDEBAR_FROM + 8);
    expect(besideThreshold).toBeGreaterThan(plainThreshold + 200);
    const besideGrowing = await sweep(besideThreshold - 8, besideThreshold + 8, 'expanded');
    expectExactThreshold(besideGrowing, 'window growing, sidebar open');
    const besideShrinking = await sweep(besideThreshold + 8, besideThreshold - 8, 'expanded');
    expectExactThreshold(besideShrinking, 'window shrinking, sidebar open');

    // At the last window width (section just under 768 px: burger), collapsing the
    // sidebar alone brings the panel back, and expanding it brings the burger back.
    expect((await measure(page)).layout).toBe('drawer');
    const roomy = await arrange(page, besideThreshold - 8, 'collapsed');
    expect(roomy.layout).toBe('panel');
    await expectArrangement(page, roomy, 'sidebar collapsed');
    const tight = await arrange(page, besideThreshold - 8, 'expanded');
    expect(tight.layout).toBe('drawer');
    await expectArrangement(page, tight, 'sidebar expanded again');

    await expect(page.getByTestId('tutor-input')).toHaveValue(typed);
  });

  test('an open burger menu turns into the side panel when the section becomes wide enough, and does not reopen by itself', async ({ signedInPage: page, user, db }) => {
    const conversation = await seedConversation(db, user, { title: 'Roman history', question: 'Who was Augustus?', answer: 'The first Roman emperor.', minutesAgo: 5 });
    await page.setViewportSize({ width: 700, height: 800 });
    await page.goto('/chat');

    await page.getByTestId('tutor-history-toggle').click();
    await expect(page.getByTestId('tutor-history-drawer')).toBeVisible();
    await expect(page.getByTestId('tutor-history-drawer').getByText(conversation.title)).toBeVisible();

    const wide = await arrange(page, 1000, 'none');
    expect(wide.layout).toBe('panel');
    await expect(page.getByTestId('tutor-history-drawer')).toHaveCount(0);
    await expect(page.getByTestId('tutor-history-overlay')).toHaveCount(0);
    await expect(page.getByTestId('tutor-history-panel').getByText(conversation.title)).toBeVisible();

    const narrow = await arrange(page, 700, 'none');
    expect(narrow.layout).toBe('drawer');
    expect(narrow.drawerOpen).toBe(false);
    await expect(page.getByTestId('tutor-history-toggle')).toHaveAttribute('aria-expanded', 'false');
  });
});

test.describe('Tutor: the burger menu', () => {
  test('opens the history, lists the conversations, loads the chosen one and closes; Escape and the backdrop close it; focus is looked after', async ({
    page,
    user,
    db,
    signInAs,
  }) => {
    const older = await seedConversation(db, user, {
      title: 'Photosynthesis basics',
      question: 'Where does photosynthesis happen?',
      answer: 'In the chloroplasts of plant cells.',
      minutesAgo: 60,
    });
    const newer = await seedConversation(db, user, {
      title: 'French verbs',
      question: 'How do I conjugate être?',
      answer: 'Je suis, tu es, il est, nous sommes, vous êtes, ils sont.',
      minutesAgo: 5,
    });

    await page.setViewportSize({ width: 390, height: 800 });
    await signInAs(page, user, { route: '/chat' });

    const toggle = page.getByTestId('tutor-history-toggle');
    const drawer = page.getByTestId('tutor-history-drawer');
    const items = drawer.getByTestId('tutor-history-item');
    const title = page.getByTestId('tutor-title');
    const messages = page.getByTestId('tutor-messages');

    // Closed to begin with: the conversation has the whole width.
    await expect(page.getByTestId('tutor-section')).toHaveAttribute('data-layout', 'drawer');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Conversation history');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAttribute('aria-controls', 'tutor-history');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId('tutor-history-panel')).toHaveCount(0);
    await expect(title).toHaveText('New conversation');

    // ── open: both conversations are listed, newest first ──
    await toggle.click();
    await expect(drawer).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer).toHaveAttribute('role', 'dialog');
    await expect(drawer).toHaveAttribute('aria-modal', 'true');
    await expect(drawer).toHaveAccessibleName('Conversation history');
    await expect(drawer).toHaveAttribute('id', 'tutor-history');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText(newer.title);
    await expect(items.nth(1)).toContainText(older.title);
    await expect(items.nth(0)).toContainText('2 messages');
    // Focus moved into the menu.
    await expect(drawer.getByTestId('tutor-history-close')).toBeFocused();

    // Tab stays inside the menu, in both directions.
    const focusInsideDrawer = () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="tutor-history-drawer"]'));
    await page.keyboard.press('Shift+Tab');
    expect(await focusInsideDrawer()).toBe(true);
    for (let presses = 0; presses < 8; presses += 1) {
      await page.keyboard.press('Tab');
      expect(await focusInsideDrawer(), `after Tab ${presses + 1}`).toBe(true);
    }

    // ── Escape closes it and gives focus back to the burger ──
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    await expect(title).toHaveText('New conversation');

    // ── the keyboard opens it too; the backdrop closes it ──
    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    const overlay = await page.getByTestId('tutor-history-overlay').boundingBox();
    const panel = await drawer.boundingBox();
    expect(overlay && panel).toBeTruthy();
    // There is backdrop to the right of the menu, even on a phone.
    expect(overlay!.x + overlay!.width - (panel!.x + panel!.width)).toBeGreaterThanOrEqual(24);
    await page.mouse.click((panel!.x + panel!.width + overlay!.x + overlay!.width) / 2, overlay!.y + overlay!.height / 2);
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // Focus goes back to the burger rather than being lost with the menu.
    await expect(toggle).toBeFocused();
    await expect(title).toHaveText('New conversation');

    // ── the close button ──
    await toggle.click();
    await drawer.getByTestId('tutor-history-close').click();
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toBeFocused();

    // ── choosing a conversation loads it and closes the menu ──
    await toggle.click();
    await items.filter({ hasText: older.title }).click();
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    await expect(title).toHaveText(older.title);
    await expect(messages).toContainText(older.question);
    await expect(messages).toContainText(older.answer);
    await expect(messages).not.toContainText(newer.answer);

    // The menu remembers which one is open; the other one loads with the keyboard alone.
    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    await expect(items.filter({ hasText: older.title })).toHaveAttribute('aria-current', 'true');
    await expect(items.filter({ hasText: newer.title })).not.toHaveAttribute('aria-current', 'true');
    await items.filter({ hasText: newer.title }).focus();
    await page.keyboard.press('Enter');
    await expect(drawer).toHaveCount(0);
    await expect(title).toHaveText(newer.title);
    await expect(messages).toContainText(newer.question);
    await expect(messages).toContainText(newer.answer);
    await expect(messages).not.toContainText(older.answer);
    await expect(toggle).toBeFocused();

    // ── "New conversation" from the menu ──
    await toggle.click();
    await drawer.getByTestId('tutor-new-conversation').click();
    await expect(drawer).toHaveCount(0);
    await expect(title).toHaveText('New conversation');
    await expect(page.getByTestId('tutor-empty')).toBeVisible();
    await expect(messages).not.toContainText(newer.answer);

    await expect(page.getByText(ERROR_TEXT)).toHaveCount(0);
    await expect(page.locator(TOASTS)).toHaveCount(0);
  });

  test('nothing overflows on a 320 px phone, with the menu closed or open and a very long conversation title', async ({ page, user, db, signInAs }) => {
    const long = await seedConversation(db, user, {
      title: 'Everything I need to know about the causes and consequences of the Industrial Revolution in Britain for the exam next Thursday morning',
      question: 'Summarise the Industrial Revolution.',
      answer: 'A-very-long-unbroken-word-that-could-push-the-layout-wider-than-the-screen-if-it-were-not-wrapped-properly-by-the-message-bubble.',
      minutesAgo: 10,
    });
    await seedConversation(db, user, { title: 'Short one', question: 'Hi', answer: 'Hello!', minutesAgo: 3 });

    await page.setViewportSize({ width: 320, height: 640 });
    await signInAs(page, user, { route: '/chat' });

    /** Elements whose box leaves the 320 px window sideways. */
    const overflowing = () =>
      page.evaluate(() => {
        const viewport = document.documentElement.clientWidth;
        const problems: string[] = [];
        if (document.documentElement.scrollWidth > viewport) problems.push(`the page scrolls sideways (${document.documentElement.scrollWidth}px wide)`);
        const scope = document.querySelector('[data-testid="tutor-section"]');
        if (!scope) return ['no Tutor section'];
        for (const element of [scope, ...Array.from(scope.querySelectorAll('*'))]) {
          const style = getComputedStyle(element);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = element.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          // Clipped by a scrolling/hidden ancestor inside the section is fine; outside the window is not.
          if (rect.right > viewport + 0.5 || rect.left < -0.5) {
            let clipped = false;
            for (let parent = element.parentElement; parent && scope.contains(parent); parent = parent.parentElement) {
              const overflowX = getComputedStyle(parent).overflowX;
              const box = parent.getBoundingClientRect();
              if (overflowX !== 'visible' && box.right <= viewport + 0.5 && box.left >= -0.5) {
                clipped = true;
                break;
              }
            }
            if (!clipped) problems.push(`${element.tagName.toLowerCase()}[${element.getAttribute('data-testid') ?? element.className}] spans ${Math.round(rect.left)}–${Math.round(rect.right)}px`);
          }
        }
        return problems;
      });

    const section = page.getByTestId('tutor-section');
    const toggle = page.getByTestId('tutor-history-toggle');
    await expect(section).toHaveAttribute('data-layout', 'drawer');
    await expect(toggle).toBeVisible();
    await expect(page.getByTestId('tutor-input')).toBeVisible();
    await expect(page.getByTestId('tutor-send')).toBeVisible();
    expect(await overflowing()).toEqual([]);

    // Menu open.
    await toggle.click();
    const drawer = page.getByTestId('tutor-history-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('tutor-history-item')).toHaveCount(2);
    expect(await overflowing()).toEqual([]);
    const drawerBox = (await drawer.boundingBox())!;
    expect(drawerBox.x).toBeGreaterThanOrEqual(0);
    expect(drawerBox.x + drawerBox.width).toBeLessThanOrEqual(320);
    // Every control of the menu is fully inside it, so it can be reached with a thumb.
    for (const control of [drawer.getByTestId('tutor-history-close'), drawer.getByTestId('tutor-new-conversation'), ...(await drawer.getByTestId('tutor-history-delete').all())]) {
      const box = (await control.boundingBox())!;
      expect(box.x, 'left edge inside the menu').toBeGreaterThanOrEqual(drawerBox.x);
      expect(box.x + box.width, 'right edge inside the menu').toBeLessThanOrEqual(drawerBox.x + drawerBox.width + 0.5);
      await expect(control).toBeVisible();
    }
    // The long title is cut short rather than widening anything.
    const longItem = drawer.getByTestId('tutor-history-item').filter({ hasText: 'Industrial Revolution' });
    const longBox = (await longItem.boundingBox())!;
    expect(longBox.x + longBox.width).toBeLessThanOrEqual(drawerBox.x + drawerBox.width + 0.5);

    // Open the long conversation: title and the unbroken word stay inside the screen.
    await longItem.click();
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId('tutor-title')).toHaveText(long.title);
    await expect(page.getByTestId('tutor-messages')).toContainText('A-very-long-unbroken-word');
    expect(await overflowing()).toEqual([]);
    await expect(toggle).toBeVisible();
    await expect(page.getByTestId('tutor-send')).toBeVisible();
    const sendBox = (await page.getByTestId('tutor-send').boundingBox())!;
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(320);
  });

  test('from 768 px of section width the same history is a side panel beside the conversation, with no burger', async ({ signedInPage: page, user, db }) => {
    const first = await seedConversation(db, user, { title: 'Cell biology', question: 'What is a ribosome?', answer: 'It builds proteins.', minutesAgo: 30 });
    const second = await seedConversation(db, user, { title: 'World capitals', question: 'Capital of Norway?', answer: 'Oslo.', minutesAgo: 2 });
    await page.goto('/chat');

    const panel = page.getByTestId('tutor-history-panel');
    await expect(page.getByTestId('tutor-section')).toHaveAttribute('data-layout', 'panel');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAccessibleName('Conversation history');
    await expect(page.getByTestId('tutor-history-toggle')).toHaveCount(0);
    await expect(panel.getByTestId('tutor-history-item')).toHaveCount(2);

    // Panel and conversation sit side by side.
    const panelBox = (await panel.boundingBox())!;
    const conversationBox = (await page.getByTestId('tutor-conversation').boundingBox())!;
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(conversationBox.x);
    expect(conversationBox.width).toBeGreaterThan(400);

    await panel.getByTestId('tutor-history-item').filter({ hasText: first.title }).click();
    await expect(page.getByTestId('tutor-title')).toHaveText(first.title);
    await expect(page.getByTestId('tutor-messages')).toContainText(first.answer);
    // The panel stays where it is.
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('tutor-history-item').filter({ hasText: first.title })).toHaveAttribute('aria-current', 'true');

    await panel.getByTestId('tutor-history-item').filter({ hasText: second.title }).click();
    await expect(page.getByTestId('tutor-messages')).toContainText(second.answer);
    await expect(page.getByTestId('tutor-messages')).not.toContainText(first.answer);
  });
});

test.describe('Tutor: when the server has no AI', () => {
  test('sending a message says clearly that it could not be sent and to try again, keeps the typed text and breaks nothing', async ({ signedInPage: page, user, db, guard, stack }) => {
    // The server has no AI key: both ways of asking (streamed, then whole) are answered 503.
    guard.allow('the server responded with a status of 503 (Service Unavailable)');

    await page.goto('/chat');
    const input = page.getByTestId('tutor-input');
    const send = page.getByTestId('tutor-send');
    const message = 'Explain the difference between mitosis and meiosis, please.';
    await expect(page.getByTestId('tutor-empty')).toBeVisible();

    const answers: Array<{ url: string; status: number; code: unknown }> = [];
    page.on('response', async (response) => {
      if (!response.url().startsWith(`${stack.apiBase}/chat/message`)) return;
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      answers.push({ url: response.url().slice(stack.apiBase.length), status: response.status(), code: body?.error?.code });
    });

    await input.fill(message);
    await expect(send).toBeEnabled();
    await send.click();

    // One clear message, in words a student understands.
    const toast = page.locator(TOASTS).filter({ hasText: 'Your message could not be sent. Please try again.' });
    await expect(toast).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(TOASTS)).toHaveCount(1);
    await expect(page.getByText(ERROR_TEXT)).toHaveCount(0);
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    await expect(page.getByText('AI_NOT_CONFIGURED')).toHaveCount(0);

    // The words are back in the box, ready to send again; nothing half-sent is left in the conversation.
    await expect(input).toHaveValue(message);
    await expect(input).toBeEnabled();
    await expect(send).toBeEnabled();
    await expect(page.getByTestId('tutor-empty')).toBeVisible();
    await expect(page.getByTestId('tutor-messages')).not.toContainText(message);
    await expect(page.getByTestId('tutor-title')).toHaveText('New conversation');

    // It really was the server saying "no AI here" — to the streamed request and to the plain one.
    await expect.poll(() => answers.map((answer) => answer.url)).toEqual(expect.arrayContaining(['/chat/message/stream', '/chat/message']));
    expect(answers.every((answer) => answer.status === 503 && answer.code === 'AI_NOT_CONFIGURED'), JSON.stringify(answers)).toBe(true);

    // Nothing was stored, and the student is still signed in on a working page.
    expect(await db.query('SELECT 1 FROM study_sessions WHERE user_id = $1::uuid', [user.id])).toEqual([]);
    expect(await db.query('SELECT 1 FROM chat_conversations WHERE user_id = $1::uuid', [user.id])).toEqual([]);
    await expect(page.getByTestId('tutor-section')).toBeVisible();
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');

    // The text is still there after a reload (it is kept as a draft) and the Tutor still opens.
    await waitForDraft<string>(page, 'tutor-draft:new', (stored) => stored === message);
    await page.reload();
    await expect(page.getByTestId('tutor-section')).toBeVisible();
    await expect(page.getByTestId('tutor-input')).toHaveValue(message);
    await page.goto('/dashboard');
    await expect(page.getByTestId('dashboard-page')).toBeVisible();
  });
});

test.describe('Tutor: conversations are private', () => {
  test("a student cannot open another student's conversation by its id — not through the API, an address, or a forged history", async ({
    signedInPage: page,
    user,
    createUser,
    api,
    db,
    guard,
    stack,
  }) => {
    const owner = await createUser({ name: 'Olive Owner' });
    const secret = `The owner's private answer ${crypto.randomUUID()}`;
    const theirs = await seedConversation(db, owner, { title: 'Private revision notes', question: 'My private question about my grades', answer: secret, minutesAgo: 15 });

    // The owner can read it (so a refusal below is about who is asking, not a broken seed).
    const own = await api(owner).get<{ conversation: { messages: Array<{ content: string }> } }>(`/chat/conversation/${theirs.id}`);
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.data)).toContain(secret);

    // ── through the API, as the other student ──
    for (const attempt of [
      await api(user).get(`/chat/conversation/${theirs.id}`),
      await api(user).get(`/chat/conversation/${theirs.id}?page=1&limit=50`),
      await api(user).get(`/chat/conversation/${theirs.id.toUpperCase()}`),
    ]) {
      expect(attempt.status).toBe(404);
      expect(JSON.stringify(attempt.data)).not.toContain(secret);
      expect(JSON.stringify(attempt.data)).not.toContain(theirs.title);
    }
    expect((await api(user).request('PATCH', `/chat/conversation/${theirs.id}`, { body: { title: 'Taken over' } })).status).toBe(404);
    expect((await api(user).delete(`/chat/conversation/${theirs.id}`)).status).toBe(404);
    const history = await api(user).get<{ conversations: Array<{ id: string }> }>('/chat/history');
    expect(history.status).toBe(200);
    expect(history.data.conversations).toEqual([]);
    expect(JSON.stringify(history.data)).not.toContain(theirs.id);
    // Signed out: nothing.
    expect((await api(user).get(`/chat/conversation/${theirs.id}`, { token: null })).status).toBe(401);
    // Untouched for its owner.
    expect(await db.one<{ title: string }>('SELECT title FROM study_sessions WHERE id = $1::uuid', [theirs.id])).toEqual({ title: theirs.title });
    expect(await db.query('SELECT 1 FROM chat_conversations WHERE session_id = $1::uuid', [theirs.id])).toHaveLength(2);

    // ── through addresses typed into the browser ──
    const leaked: string[] = [];
    page.on('response', async (response) => {
      if (!response.url().startsWith(stack.apiUrl)) return;
      const text = await response.text().catch(() => '');
      if (text.includes(secret) || text.includes(theirs.title)) leaked.push(response.url());
    });
    for (const address of [`/chat?conversation=${theirs.id}`, `/chat?conversationId=${theirs.id}`, `/chat?session=${theirs.id}`, `/chat?id=${theirs.id}`, `/chat#${theirs.id}`]) {
      await page.goto(address);
      await expect(page.getByTestId('tutor-section'), address).toBeVisible();
      await expect(page.getByTestId('tutor-empty'), address).toBeVisible();
      await expect(page.getByTestId('tutor-title'), address).toHaveText('New conversation');
      await page.waitForLoadState('networkidle');
      await expect(page.getByText(secret), address).toHaveCount(0);
      await expect(page.getByText(theirs.title), address).toHaveCount(0);
    }
    // There is no page per conversation id.
    await page.goto(`/chat/${theirs.id}`);
    await expect(page.getByRole('heading', { name: /not found|404/i }).first()).toBeVisible();
    await expect(page.getByText(secret)).toHaveCount(0);

    // ── through a history list made to contain the other student's conversation ──
    // (as if the id had been guessed or seen over a shoulder: the browser asks the real server for it)
    guard.allow('the server responded with a status of 404 (Not Found)');
    await page.route(`${stack.apiBase}/chat/history*`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          conversations: [{ id: theirs.id, title: 'Guessed conversation', subject: 'General', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), message_count: 2 }],
          totalCount: 1,
          page: 1,
          limit: 20,
        }),
      });
    });
    await page.goto('/chat');
    const item = page.getByTestId('tutor-history-panel').getByTestId('tutor-history-item');
    await expect(item).toHaveCount(1);
    const refused = page.waitForResponse((response) => response.url().includes(`/api/chat/conversation/${theirs.id}`));
    await item.click();
    expect((await refused).status()).toBe(404);

    // A plain "could not be loaded" state, with none of the owner's words.
    const notLoaded = page.getByTestId('tutor-messages-error');
    await expect(notLoaded).toBeVisible({ timeout: 20_000 });
    await expect(notLoaded).toContainText('This conversation could not be loaded.');
    await expect(page.getByTestId('tutor-messages')).not.toContainText(secret);
    await expect(page.getByText(secret)).toHaveCount(0);
    await expect(page.getByText('My private question about my grades')).toHaveCount(0);
    await expect(page.getByText(ERROR_TEXT)).toHaveCount(0);
    expect(leaked).toEqual([]);
  });
});
