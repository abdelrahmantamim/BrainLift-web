import type { Locator, Page } from '@playwright/test';
import { test, expect, type ApiClient } from './support/fixtures';

/**
 * Layout, measured. Every check here reads real boxes from the browser
 * (`getBoundingClientRect`, text ranges, computed colours) — never class
 * names — at the widths students actually use, 320 px to 1600 px.
 */

const WIDTHS = [320, 360, 375, 414, 480, 600, 768, 834, 1024, 1280, 1440, 1600] as const;
const heightFor = (width: number): number => (width < 600 ? 740 : width < 1100 ? 1024 : 900);
/** The progress numbers are worked out on the server; on a busy machine that answer can take a while. */
const STATS_TIMEOUT = 30_000;

// ───────────────────────────── measuring tools that run in the page ─────────────────────────────

interface CardOptions {
  /** Test id of one card. */
  card: string;
  /** Attribute holding the card's item id. */
  idAttribute: string;
  /** Test id of the tag row inside a card, and of its "+N" chip. */
  tags: string;
  tagsMore: string;
  /** How many tags each item really has, by item id. */
  tagTotals: Record<string, number>;
}

/** One piece of text and everything needed to work out how readable it is. */
interface TextSample {
  what: string;
  /** Text colour with every opacity above it applied: r, g, b (0–255), alpha (0–1). */
  color: [number, number, number, number];
  /** Every colour that can be behind the text (more than one under a gradient), opaque. */
  backgrounds: Array<[number, number, number]>;
}

interface LayoutTools {
  overflow(): string[];
  cards(options: CardOptions): string[];
  overlaps(rootSelector: string): string[];
  sizes(): string[];
  secondaryText(): { samples: TextSample[]; unknown: string[] };
}

/** Installed in every page before it loads (see `prepare`). Self-contained: it runs in the browser. */
function installLayoutTools(): void {
  const TOL = 0.5;
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="menuitem"], [tabindex]:not([tabindex="-1"])';

  const describe = (element: Element): string => {
    const id = element.getAttribute('data-testid');
    const text = (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 32);
    const label = element.getAttribute('aria-label');
    return `<${element.tagName.toLowerCase()}${id ? ` ${id}` : ''}${text ? ` "${text}"` : label ? ` "${label.slice(0, 32)}"` : ''}>`;
  };
  const px = (value: number): string => `${Math.round(value * 10) / 10}`;
  const shown = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    return (element as HTMLElement).checkVisibility({ checkVisibilityCSS: true });
  };
  const ownText = (element: Element): string =>
    Array.from(element.childNodes)
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? '')
      .join('')
      .trim();
  /** Hidden from sight on purpose (screen-reader text): a 1 px clipped box. */
  const screenReaderOnly = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return rect.width <= 1.5 && rect.height <= 1.5;
  };

  const overflow = (): string[] => {
    const problems: string[] = [];
    const root = document.documentElement;
    const width = root.clientWidth;
    if (root.scrollWidth > width) problems.push(`the page is ${root.scrollWidth} px wide in a ${width} px screen`);
    if (document.body.scrollWidth > width) problems.push(`the page body is ${document.body.scrollWidth} px wide in a ${width} px screen`);
    const before = window.scrollX;
    window.scrollTo(before + 500, window.scrollY);
    if (window.scrollX !== before) problems.push(`the page scrolls sideways by ${window.scrollX - before} px`);
    window.scrollTo(before, window.scrollY);

    const sideScroller = (element: Element): boolean => {
      const style = getComputedStyle(element);
      return (style.overflowX === 'auto' || style.overflowX === 'scroll') && element.scrollWidth > element.clientWidth + 1;
    };
    const insideSideScroller = (element: Element): boolean => {
      for (let parent = element.parentElement; parent; parent = parent.parentElement) if (sideScroller(parent)) return true;
      return false;
    };
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      if (!shown(element)) continue;
      // A whole area of the page that scrolls sideways is the page scrolling sideways.
      if (sideScroller(element) && element.clientWidth >= width * 0.5) {
        problems.push(`${describe(element)} scrolls sideways: ${element.scrollWidth} px of content in ${element.clientWidth} px`);
      }
      if (ownText(element) === '' && !element.matches(INTERACTIVE)) continue;
      if (screenReaderOnly(element)) continue;
      const rect = element.getBoundingClientRect();
      const cutLeft = rect.left < -TOL && rect.right > TOL;
      const cutRight = rect.right > width + TOL && rect.left < width - TOL;
      if (!cutLeft && !cutRight) continue;
      if (insideSideScroller(element)) continue;
      problems.push(`${describe(element)} is cut off by the edge of the screen: it spans ${px(rect.left)}–${px(rect.right)} px of ${width}`);
    }
    return problems.slice(0, 25);
  };

  const intersects = (a: DOMRect, b: DOMRect): boolean =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > TOL && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > TOL;

  const overlapsIn = (root: Element, name: string): string[] => {
    const problems: string[] = [];
    const controls = Array.from(root.querySelectorAll(INTERACTIVE)).filter((element) => shown(element) && !screenReaderOnly(element));
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i];
        const b = controls[j];
        if (a.contains(b) || b.contains(a)) continue;
        if (intersects(a.getBoundingClientRect(), b.getBoundingClientRect())) problems.push(`${name}: ${describe(a)} and ${describe(b)} overlap`);
      }
    }
    return problems;
  };

  const overlaps = (rootSelector: string): string[] =>
    Array.from(document.querySelectorAll(rootSelector)).flatMap((root, index) => overlapsIn(root, `${rootSelector} ${index + 1}`));

  const cards = (options: CardOptions): string[] => {
    const problems: string[] = [];
    const width = document.documentElement.clientWidth;
    const all = Array.from(document.querySelectorAll(`[data-testid="${options.card}"]`));
    if (all.length === 0) problems.push('there are no cards on the page');

    all.forEach((card, index) => {
      const name = `card ${index + 1}`;
      const say = (text: string) => problems.push(`${name}: ${text}`);
      const box = card.getBoundingClientRect();
      if (box.left < -TOL || box.right > width + TOL) say(`sticks out of the screen: ${px(box.left)}–${px(box.right)} px of ${width}`);
      if (card.scrollWidth > card.clientWidth + 1) say(`its content is ${card.scrollWidth} px wide in a ${card.clientWidth} px card`);

      // Everything in the card is inside the card.
      for (const element of Array.from(card.querySelectorAll('*'))) {
        if (!shown(element)) continue;
        const rect = element.getBoundingClientRect();
        if (rect.left < box.left - TOL || rect.right > box.right + TOL || rect.top < box.top - TOL || rect.bottom > box.bottom + TOL) {
          say(`${describe(element)} sticks out of the card: ${px(rect.left)},${px(rect.top)}–${px(rect.right)},${px(rect.bottom)} against ${px(box.left)},${px(box.top)}–${px(box.right)},${px(box.bottom)}`);
        }
      }

      // Start and Edit: each on its own row, as wide as the card's content, tall enough to tap, label whole.
      const style = getComputedStyle(card);
      const contentLeft = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
      const contentRight = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
      const buttons = (['Start', 'Edit'] as const).map((label) => {
        const found = card.querySelectorAll(`[data-testid="card-${label.toLowerCase()}"]`);
        if (found.length !== 1) say(`has ${found.length} ${label} buttons`);
        return { label, button: found[0] as HTMLElement | undefined };
      });
      for (const { label, button } of buttons) {
        if (!button) continue;
        if (!shown(button)) {
          say(`${label} is not visible`);
          continue;
        }
        const rect = button.getBoundingClientRect();
        if (Math.abs(rect.left - contentLeft) > 1 || Math.abs(rect.right - contentRight) > 1) {
          say(`${label} is not full width: ${px(rect.left)}–${px(rect.right)} px, the card's content is ${px(contentLeft)}–${px(contentRight)} px`);
        }
        if (rect.height < 40) say(`${label} is only ${px(rect.height)} px tall`);
        if (button.scrollWidth > button.clientWidth + 1) say(`${label}'s label is wider than the button`);

        // The label: the whole word, on one line, inside the button.
        const texts: Text[] = [];
        const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) if ((node.textContent ?? '').trim() !== '') texts.push(node as Text);
        if (texts.length !== 1 || (texts[0].textContent ?? '').trim() !== label) {
          say(`${label} is labelled "${(button.textContent ?? '').trim()}"`);
        } else {
          const range = document.createRange();
          range.selectNodeContents(texts[0]);
          const lines = Array.from(range.getClientRects()).filter((line) => line.width > 0);
          if (lines.length !== 1) say(`${label}'s label is on ${lines.length} lines`);
          const text = range.getBoundingClientRect();
          if (text.left < rect.left - TOL || text.right > rect.right + TOL || text.top < rect.top - TOL || text.bottom > rect.bottom + TOL) {
            say(`${label}'s label is cut off by its button`);
          }
          const parentStyle = getComputedStyle(texts[0].parentElement as Element);
          if (parentStyle.textOverflow === 'ellipsis' && (texts[0].parentElement as HTMLElement).scrollWidth > (texts[0].parentElement as HTMLElement).clientWidth) {
            say(`${label}'s label is shortened with "…"`);
          }
          const icon = button.querySelector('svg');
          if (icon) {
            const iconRect = icon.getBoundingClientRect();
            if (iconRect.right > text.left + TOL) say(`${label}'s icon runs into its label`);
            if (iconRect.bottom <= text.top || iconRect.top >= text.bottom) say(`${label}'s icon is on a different line than its label`);
          }
        }

        // Alone on its row: nothing else in the card shares its band.
        for (const element of Array.from(card.querySelectorAll('*'))) {
          if (element === button || element.contains(button) || button.contains(element)) continue;
          if (!shown(element) || screenReaderOnly(element)) continue;
          const other = element.getBoundingClientRect();
          if (Math.min(other.bottom, rect.bottom) - Math.max(other.top, rect.top) > TOL) {
            say(`${label} shares its row with ${describe(element)}`);
            break;
          }
        }
      }
      const [start, edit] = buttons.map((entry) => entry.button);
      if (start && edit && edit.getBoundingClientRect().top < start.getBoundingClientRect().bottom) say('Edit is not below Start');

      problems.push(...overlapsIn(card, name));

      // Tags: every chip inside the row, the row inside the card, and none silently missing.
      const id = card.getAttribute(options.idAttribute) ?? '';
      const total = options.tagTotals[id];
      const row = card.querySelector(`[data-testid="${options.tags}"]`);
      if (total === undefined) say(`is not one of the seeded items (${id})`);
      else if (total === 0) {
        if (row) say('shows a tag row without having tags');
      } else if (!row || !shown(row)) say(`does not show its ${total} tags`);
      else {
        const rowRect = row.getBoundingClientRect();
        if (rowRect.left < contentLeft - TOL || rowRect.right > contentRight + TOL) say(`its tag row is wider than the card: ${px(rowRect.left)}–${px(rowRect.right)} px`);
        if (row.scrollWidth > row.clientWidth + 1) say(`its tags are ${row.scrollWidth} px wide in a ${row.clientWidth} px row`);
        const chips = Array.from(row.children).filter((chip) => shown(chip));
        for (const chip of chips) {
          const rect = chip.getBoundingClientRect();
          if (rect.left < rowRect.left - TOL || rect.right > rowRect.right + TOL || rect.top < rowRect.top - TOL || rect.bottom > rowRect.bottom + TOL) {
            say(`the tag ${describe(chip)} sticks out of the tag row`);
          }
        }
        for (let i = 0; i < chips.length; i += 1) {
          for (let j = i + 1; j < chips.length; j += 1) {
            if (intersects(chips[i].getBoundingClientRect(), chips[j].getBoundingClientRect())) say(`the tags ${describe(chips[i])} and ${describe(chips[j])} overlap`);
          }
        }
        const more = row.querySelector(`[data-testid="${options.tagsMore}"]`);
        const hidden = more ? Number((ownText(more).match(/^\+(\d+)$/) ?? [])[1] ?? NaN) : 0;
        const visibleTags = chips.length - (more ? 1 : 0);
        if (visibleTags < 1) say('shows none of its tags');
        if (visibleTags + hidden !== total) say(`shows ${visibleTags} tags and "+${hidden}" of ${total}`);
      }
    });
    return problems.slice(0, 40);
  };

  const sizes = (): string[] => {
    const problems: string[] = [];
    for (const icon of Array.from(document.querySelectorAll('svg'))) {
      if (icon.parentElement?.closest('svg') || !shown(icon)) continue;
      const rect = icon.getBoundingClientRect();
      if (rect.width > 48 + TOL || rect.height > 48 + TOL) problems.push(`the icon in ${describe(icon.parentElement ?? icon)} is ${px(rect.width)}×${px(rect.height)} px`);
    }
    for (const image of Array.from(document.querySelectorAll('img, picture, video, canvas, [role="img"]'))) {
      if (!shown(image) || image.closest('svg')) continue;
      const rect = image.getBoundingClientRect();
      if (rect.width > 240 + TOL || rect.height > 240 + TOL) problems.push(`the image ${describe(image)} is ${px(rect.width)}×${px(rect.height)} px`);
    }
    // Icons drawn as a character (emoji).
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      const text = ownText(element);
      if (text === '' || !/^[\p{Extended_Pictographic}️‍\s]+$/u.test(text) || !shown(element)) continue;
      const size = parseFloat(getComputedStyle(element).fontSize);
      if (size > 48 + TOL) problems.push(`the icon "${text}" is drawn ${px(size)} px tall`);
    }
    return problems;
  };

  type Rgba = [number, number, number, number];
  const parseColor = (value: string): Rgba | null => {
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
    return null;
  };
  const over = (top: Rgba, bottom: [number, number, number]): [number, number, number] => [
    top[0] * top[3] + bottom[0] * (1 - top[3]),
    top[1] * top[3] + bottom[1] * (1 - top[3]),
    top[2] * top[3] + bottom[2] * (1 - top[3]),
  ];

  const secondaryText = (): { samples: TextSample[]; unknown: string[] } => {
    // The theme's secondary text colour, as the browser resolves it right now.
    const probe = document.createElement('span');
    probe.style.color = 'var(--pg-text-secondary)';
    document.body.appendChild(probe);
    const secondary = parseColor(getComputedStyle(probe).color);
    probe.remove();
    if (!secondary) return { samples: [], unknown: ['the secondary text colour could not be read'] };

    const samples = new Map<string, TextSample>();
    const unknown: string[] = [];
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      if (ownText(element) === '' || !shown(element) || screenReaderOnly(element)) continue;
      if (element.closest(':disabled, [aria-disabled="true"]')) continue;
      const color = parseColor(getComputedStyle(element).color);
      if (!color) continue;
      if (Math.abs(color[0] - secondary[0]) > 1 || Math.abs(color[1] - secondary[1]) > 1 || Math.abs(color[2] - secondary[2]) > 1) continue;

      const chain: Element[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) chain.unshift(node);
      let backgrounds: Array<[number, number, number]> = [[255, 255, 255]];
      let opacity = 1;
      let readable = true;
      for (const layer of chain) {
        const style = getComputedStyle(layer);
        opacity *= parseFloat(style.opacity);
        const fill = parseColor(style.backgroundColor);
        if (fill && fill[3] > 0) backgrounds = backgrounds.map((behind) => over([fill[0], fill[1], fill[2], fill[3] * opacity], behind));
        if (style.backgroundImage !== 'none') {
          const stops = (style.backgroundImage.match(/rgba?\([^)]+\)|color\(srgb [^)]+\)/g) ?? []).map(parseColor).filter((stop): stop is Rgba => stop !== null);
          if (/url\(/.test(style.backgroundImage) || stops.length === 0) readable = false;
          else backgrounds = backgrounds.flatMap((behind) => stops.map((stop) => over([stop[0], stop[1], stop[2], stop[3] * opacity], behind)));
        }
      }
      if (!readable) {
        unknown.push(`${describe(element)} is over a picture`);
        continue;
      }
      const sample: TextSample = { what: describe(element), color: [color[0], color[1], color[2], color[3] * opacity], backgrounds };
      const key = JSON.stringify([sample.color.map((part) => Math.round(part * 100)), sample.backgrounds.map((background) => background.map(Math.round))]);
      if (!samples.has(key)) samples.set(key, sample);
    }
    return { samples: Array.from(samples.values()), unknown };
  };

  (window as unknown as { __layout: LayoutTools }).__layout = { overflow, cards, overlaps, sizes, secondaryText };
}

/** Runs one of the measuring tools in the page. */
function tools<K extends keyof LayoutTools>(page: Page, name: K, argument?: Parameters<LayoutTools[K]>[0]): Promise<ReturnType<LayoutTools[K]>> {
  return page.evaluate(
    ([method, value]) => {
      const layout = (window as unknown as { __layout: Record<string, (argument?: unknown) => unknown> }).__layout;
      return layout[method](value);
    },
    [name, argument] as const,
  ) as Promise<ReturnType<LayoutTools[K]>>;
}

/** Sets the screen size and installs the measuring tools; call before the page loads the app. */
async function prepare(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: heightFor(width) });
  await page.addInitScript(installLayoutTools);
}

/** Fonts in, images decoded: the layout is the one the student looks at. */
async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, (image) => (image.complete ? undefined : image.decode().catch(() => undefined))));
  });
}

const expectNoOverflow = async (page: Page, where: string): Promise<void> => {
  await settled(page);
  await expect.poll(() => tools(page, 'overflow'), { message: `${where}: nothing is wider than the screen` }).toEqual([]);
};

// ───────────────────────────── the library every test looks at ─────────────────────────────

const WORD_45 = 'Pneumonoultramicroscopicsilicovolcanoconiosis';
/** 120 characters, not one space. */
const TITLE_UNBROKEN = `${WORD_45}${WORD_45}${WORD_45}`.slice(0, 120);
const TITLE_LONG =
  'An introduction to the comparative anatomy and physiology of vertebrate cardiovascular systems, with worked examples for the spring examination period';
const CATEGORY_LONG = 'interdisciplinary-environmental-biogeochemistry-and-sustainability-studies';
const TAGS_15 = [
  'exam',
  'week 1',
  'a-very-long-tag-without-any-spaces-that-keeps-going-and-going-and-going',
  'another long tag with several words that reads like a whole sentence',
  'bio',
  'chapter 12',
  'revision',
  'lecture notes',
  'Supercalifragilisticexpialidocious',
  'lab',
  'midterm',
  'important',
  'group project',
  'to review',
  'final',
];

interface Library {
  decks: Record<string, number>;
  quizzes: Record<string, number>;
  /** A plain deck and a plain quiz to open in the editors. */
  deckId: string;
  quizId: string;
}

const QUESTIONS = [
  { question: 'Which chamber pumps blood to the lungs?', options: ['Left atrium', 'Right ventricle', 'Left ventricle', 'Right atrium'], correctAnswer: 1, explanation: 'The right ventricle feeds the pulmonary artery.' },
  { question: 'How many chambers does a frog heart have?', options: ['Two', 'Three', 'Four', 'Five'], correctAnswer: 1, explanation: '' },
  { question: TITLE_LONG, options: [TITLE_UNBROKEN, 'A short one', TITLE_LONG, 'No'], correctAnswer: 0, explanation: TITLE_LONG },
];

async function seedLibrary(client: ApiClient): Promise<Library> {
  const deckSeeds = [
    { name: 'Biology', category: 'science', tags: ['exam'] },
    { name: TITLE_UNBROKEN, category: CATEGORY_LONG, tags: TAGS_15 },
    { name: TITLE_LONG, category: 'history', tags: [...TAGS_15].reverse() },
    { name: 'Chemistry', category: null, tags: [] },
    { name: 'Short name, long everything else', category: CATEGORY_LONG, tags: [TAGS_15[2], TAGS_15[3], TAGS_15[8]] },
    { name: 'Maths', category: 'math', tags: ['algebra', 'geometry'] },
  ];
  const decks: Record<string, number> = {};
  let deckId = '';
  for (const seed of deckSeeds) {
    const deck = await client.seedDeck({
      ...seed,
      cards: [
        { question: 'What does the mitochondrion do?', answer: 'It makes ATP.' },
        { question: TITLE_LONG, answer: TITLE_UNBROKEN },
        { question: 'Third question', answer: 'Third answer' },
      ],
    });
    decks[deck.id] = seed.tags.length;
    if (seed.name === 'Biology') deckId = deck.id;
  }

  const quizSeeds = [
    { title: 'Heart basics', description: 'Chapter 3', category: 'science', difficulty: 'easy', tags: ['exam'] },
    { title: TITLE_UNBROKEN, description: TITLE_UNBROKEN, category: CATEGORY_LONG, difficulty: 'hard', tags: TAGS_15 },
    { title: TITLE_LONG, description: TITLE_LONG, category: 'history', difficulty: 'medium', tags: [...TAGS_15].reverse() },
    { title: 'Plain quiz', description: null, category: null, difficulty: null, tags: [] },
    { title: 'Short title, long everything else', description: 'Notes', category: CATEGORY_LONG, difficulty: 'hard', tags: [TAGS_15[2], TAGS_15[3], TAGS_15[8]] },
    { title: 'Algebra', description: null, category: 'math', difficulty: 'easy', tags: ['algebra', 'geometry'] },
  ];
  const quizzes: Record<string, number> = {};
  let quizId = '';
  const results = await client.push(
    quizSeeds.map((seed, index) => {
      const id = crypto.randomUUID();
      quizzes[id] = seed.tags.length;
      if (seed.title === 'Heart basics') quizId = id;
      return {
        kind: 'put' as const,
        entity: 'quiz' as const,
        id,
        patch: {
          ...seed,
          questions: QUESTIONS.map((question) => ({ ...question, id: crypto.randomUUID() })),
          sourceType: 'manual',
          createdAt: new Date(Date.now() - index * 60_000).toISOString(),
        },
      };
    }),
  );
  expect(results.map((result) => result.status), 'the quizzes were stored').toEqual(quizSeeds.map(() => 'applied'));
  return { decks, quizzes, deckId, quizId };
}

interface ListPage {
  route: string;
  page: string;
  list: string;
  viewButton: (view: 'grid' | 'list') => string;
  menuButton: string;
  menu: (page: Page) => Locator;
  options: (library: Library) => CardOptions;
}

const DECK_LIST: ListPage = {
  route: '/flashcards',
  page: 'flashcards-page',
  list: 'deck-list',
  viewButton: (view) => `view-${view}`,
  menuButton: 'deck-menu',
  menu: (page) => page.getByRole('menu'),
  options: (library) => ({ card: 'deck-card', idAttribute: 'data-deck-id', tags: 'deck-tags', tagsMore: 'deck-tags-more', tagTotals: library.decks }),
};

const QUIZ_LIST: ListPage = {
  route: '/quizzes',
  page: 'quizzes-page',
  list: 'quiz-list',
  viewButton: (view) => `quiz-view-${view}`,
  menuButton: 'card-menu',
  menu: (page) => page.getByTestId('card-menu-list'),
  options: (library) => ({ card: 'quiz-card', idAttribute: 'data-quiz-id', tags: 'card-tags', tagsMore: 'card-tags-more', tagTotals: library.quizzes }),
};

async function showView(page: Page, list: ListPage, view: 'grid' | 'list', library: Library): Promise<void> {
  const options = list.options(library);
  await page.getByTestId(list.viewButton(view)).click();
  await expect(page.getByTestId(list.viewButton(view))).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(list.list)).toHaveAttribute('data-view', view);
  await expect(page.getByTestId(options.card)).toHaveCount(Object.keys(options.tagTotals).length);
  await settled(page);
}

/** Opens a card's menu and checks that all of it is on screen and can be reached. */
async function expectMenuOnScreen(page: Page, list: ListPage, card: Locator, where: string): Promise<void> {
  await card.getByTestId(list.menuButton).click();
  const menu = list.menu(page);
  await expect(menu).toBeVisible();
  await expect
    .poll(
      () =>
        menu.evaluate((element) => {
          const problems: string[] = [];
          const width = document.documentElement.clientWidth;
          const height = window.innerHeight;
          const rect = element.getBoundingClientRect();
          const at = `${Math.round(rect.left)},${Math.round(rect.top)}–${Math.round(rect.right)},${Math.round(rect.bottom)} in ${width}×${height}`;
          if (rect.left < -0.5 || rect.right > width + 0.5) problems.push(`the menu is cut off sideways (${at})`);
          if (rect.top < -0.5 || rect.bottom > height + 0.5) problems.push(`the menu is cut off above or below (${at})`);
          const items = Array.from(element.querySelectorAll('[role="menuitem"]'));
          if (items.length < 4) problems.push(`the menu has only ${items.length} items`);
          for (const item of items) {
            const box = item.getBoundingClientRect();
            const label = (item.textContent ?? '').trim();
            if (box.left < rect.left - 0.5 || box.right > rect.right + 0.5) problems.push(`"${label}" is wider than the menu`);
            if (item.scrollWidth > item.clientWidth + 1) problems.push(`"${label}" does not fit its row`);
            if (box.height < 40) problems.push(`"${label}" is only ${Math.round(box.height)} px tall`);
            // Nothing lies on top of it.
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            if (!hit || !(item === hit || item.contains(hit))) problems.push(`"${label}" is covered by something else`);
          }
          return problems;
        }),
      { message: `${where}: the card menu is fully on screen` },
    )
    .toEqual([]);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

async function auditList(page: Page, list: ListPage, library: Library, where: string): Promise<void> {
  for (const view of ['grid', 'list'] as const) {
    await showView(page, list, view, library);
    const options = list.options(library);
    await expect.poll(() => tools(page, 'cards', options), { message: `${where}, ${view} view: every card is laid out properly` }).toEqual([]);
    await expectNoOverflow(page, `${where}, ${view} view`);
    const cards = page.getByTestId(options.card);
    await expectMenuOnScreen(page, list, cards.first(), `${where}, ${view} view, first card`);
    await expectMenuOnScreen(page, list, cards.last(), `${where}, ${view} view, last card`);
  }
}

// ───────────────────────────── lists of decks and quizzes ─────────────────────────────

test.describe('deck and quiz cards at every width', () => {
  for (const list of [DECK_LIST, QUIZ_LIST]) {
    for (const width of WIDTHS) {
      test(`${list.route} at ${width} px: cards fit the screen, Start and Edit each fill their own row, nothing overlaps, in grid and list view`, async ({
        page,
        user,
        api,
        signInAs,
      }) => {
        const library = await seedLibrary(api(user));
        await prepare(page, width);
        await signInAs(page, user, { route: list.route });
        await expect(page.getByTestId(list.page)).toBeVisible();
        await auditList(page, list, library, `${list.route} at ${width} px`);
      });
    }
  }

  test('a list that is resized while open re-fits its cards and tags at every width on the way', async ({ page, user, api, signInAs }) => {
    test.setTimeout(120_000);
    const library = await seedLibrary(api(user));
    await prepare(page, 1600);
    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.getByTestId('flashcards-page')).toBeVisible();
    await showView(page, DECK_LIST, 'grid', library);
    // From the widest to the narrowest and back up: a rotated tablet, a dragged window edge.
    for (const width of [...WIDTHS].reverse().concat([480, 834, 1440])) {
      await page.setViewportSize({ width, height: heightFor(width) });
      await expect
        .poll(() => tools(page, 'cards', DECK_LIST.options(library)), { message: `/flashcards resized to ${width} px` })
        .toEqual([]);
      await expectNoOverflow(page, `/flashcards resized to ${width} px`);
    }
  });
});

// ───────────────────────────── editors, creation pages, quiz and study ─────────────────────────────

interface Minimums {
  /** The name / title field. */
  title: number;
  /** Question, answer, explanation and description boxes. */
  text: number;
  /** One answer option of a quiz question (it shares its row with the "correct" mark and the remove button). */
  option: number;
}

/** What "comfortably wide" means here: room for a few words at 320 px, a full sentence from a tablet up. */
const MINIMUM_WIDTHS: Record<320 | 768 | 1280, Minimums> = {
  320: { title: 240, text: 220, option: 150 },
  768: { title: 420, text: 300, option: 300 },
  1280: { title: 480, text: 400, option: 400 },
};

/**
 * Width, height and type size of every visible field with that test id. The
 * field is the box the student sees: the control itself, or — for a tags
 * field, where chips and the text cursor share one box — the bordered box
 * right around it.
 */
const fieldBoxes = (page: Page, testId: string): Promise<Array<{ width: number; height: number; fontSize: number }>> =>
  page.evaluate(
    (id) =>
      Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
        .filter((field) => field.getBoundingClientRect().width > 0)
        .map((field) => {
          const bordered = (element: Element) => parseFloat(getComputedStyle(element).borderTopWidth) > 0;
          const box = bordered(field) || !field.parentElement || !bordered(field.parentElement) ? field : field.parentElement;
          return {
            width: box.getBoundingClientRect().width,
            height: box.getBoundingClientRect().height,
            fontSize: parseFloat(getComputedStyle(field).fontSize),
          };
        }),
    testId,
  );

async function expectComfortableFields(page: Page, where: string, fields: Array<{ testId: string; kind: keyof Minimums; atLeast: number }>, minimums: Minimums): Promise<void> {
  for (const field of fields) {
    const boxes = await fieldBoxes(page, field.testId);
    expect(boxes.length, `${where}: ${field.testId} fields on the page`).toBeGreaterThanOrEqual(field.atLeast);
    for (const [index, box] of boxes.entries()) {
      const name = `${where}: ${field.testId} #${index + 1}`;
      expect(box.width, `${name} is wide enough to type in`).toBeGreaterThanOrEqual(minimums[field.kind]);
      expect(box.height, `${name} is tall enough to tap`).toBeGreaterThanOrEqual(40);
      expect(box.fontSize, `${name} uses readable type`).toBeGreaterThanOrEqual(14);
    }
  }
  expect(await tools(page, 'overlaps', 'main, [data-testid$="-page"]'), `${where}: no two controls overlap`).toEqual([]);
}

const DECK_FIELDS = [
  { testId: 'deck-name-input', kind: 'title', atLeast: 1 },
  { testId: 'deck-tags-input', kind: 'text', atLeast: 1 },
  { testId: 'card-question-input', kind: 'text', atLeast: 1 },
  { testId: 'card-answer-input', kind: 'text', atLeast: 1 },
] as const;

const QUIZ_FIELDS = [
  { testId: 'quiz-title-input', kind: 'title', atLeast: 1 },
  { testId: 'quiz-description-input', kind: 'text', atLeast: 1 },
  { testId: 'quiz-tags-input', kind: 'text', atLeast: 1 },
  { testId: 'question-text-input', kind: 'text', atLeast: 1 },
  { testId: 'option-input', kind: 'option', atLeast: 4 },
  { testId: 'question-explanation-input', kind: 'text', atLeast: 1 },
] as const;

/** Opens each working page in turn and hands it to `check` once it is showing. */
async function visitWorkPages(page: Page, library: Library, check: (name: string, kind: 'deck-edit' | 'quiz-edit' | 'deck-create' | 'quiz-create' | 'quiz-take' | 'study') => Promise<void>): Promise<void> {
  await page.goto(`/flashcards/${library.deckId}/edit`);
  await expect(page.getByTestId('edit-row')).toHaveCount(3);
  await check('the deck editor', 'deck-edit');

  await page.goto(`/quiz/${library.quizId}/edit`);
  await expect(page.getByTestId('edit-row')).toHaveCount(3);
  await check('the quiz editor', 'quiz-edit');

  await page.goto('/flashcards/create/manual');
  await expect(page.getByTestId('deck-create-page')).toBeVisible();
  await expect(page.getByTestId('create-row').first()).toBeVisible();
  await check('the deck creation page', 'deck-create');

  await page.goto('/quiz/create/manual');
  await expect(page.getByTestId('quiz-create-page')).toBeVisible();
  await expect(page.getByTestId('edit-row').first()).toBeVisible();
  await check('the quiz creation page', 'quiz-create');

  await page.goto(`/quiz/${library.quizId}/take`);
  await expect(page.getByTestId('quiz-take-page')).toBeVisible();
  await expect(page.getByTestId('quiz-option').first()).toBeVisible();
  await check('the quiz, first question', 'quiz-take');
  // One question and its options are very long, with and without spaces: answer on until it is showing.
  for (let asked = 0; asked < QUESTIONS.length - 1 && !((await page.getByTestId('quiz-question').textContent()) ?? '').includes('comparative anatomy'); asked += 1) {
    await page.getByTestId('quiz-option').first().click();
    await page.getByTestId('quiz-submit').click();
    await page.getByTestId('quiz-next').click();
  }
  await expect(page.getByTestId('quiz-question')).toContainText('comparative anatomy');
  await check('the quiz, long question', 'quiz-take');
  await page.getByTestId('quiz-option').nth(1).click();
  await page.getByTestId('quiz-submit').click();
  await expect(page.getByTestId('quiz-explanation')).toBeVisible();
  await check('the quiz, long answer explained', 'quiz-take');

  await page.goto(`/flashcards/${library.deckId}/study`);
  await expect(page.getByTestId('study-session')).toBeVisible();
  await check('the study page, question side', 'study');
  await page.getByTestId('study-flip').click();
  await expect(page.locator('[data-testid^="study-rate-"]').first()).toBeVisible();
  await check('the study page, answer side', 'study');
}

test.describe('editors, creation pages, quiz and study', () => {
  for (const width of [320, 768, 1280] as const) {
    test(`at ${width} px nothing scrolls sideways and the text fields are comfortably wide`, async ({ page, user, api, signInAs }) => {
      test.setTimeout(120_000);
      const library = await seedLibrary(api(user));
      await prepare(page, width);
      await signInAs(page, user, { route: '/flashcards' });
      await expect(page.getByTestId('deck-card')).toHaveCount(6);

      await visitWorkPages(page, library, async (name, kind) => {
        const where = `${name} at ${width} px`;
        await expectNoOverflow(page, where);
        if (kind === 'deck-edit' || kind === 'deck-create') await expectComfortableFields(page, where, [...DECK_FIELDS], MINIMUM_WIDTHS[width]);
        if (kind === 'quiz-edit' || kind === 'quiz-create') await expectComfortableFields(page, where, [...QUIZ_FIELDS], MINIMUM_WIDTHS[width]);
        if (kind === 'quiz-take' || kind === 'study') {
          expect(await tools(page, 'overlaps', 'main, [data-testid$="-page"], [data-testid="study-session"]'), `${where}: no two controls overlap`).toEqual([]);
        }
      });
    });
  }

  for (const editor of [
    { name: 'deck', route: (library: Library) => `/flashcards/${library.deckId}/edit`, buttons: ['edit-add', 'edit-shuffle', 'edit-undo', 'edit-redo', 'edit-done'] },
    { name: 'quiz', route: (library: Library) => `/quiz/${library.quizId}/edit`, buttons: ['edit-add', 'edit-shuffle', 'edit-undo', 'edit-redo', 'edit-done', 'edit-start'] },
  ]) {
    test(`at 320 px the ${editor.name} editor's toolbar keeps every button whole, apart and on screen`, async ({ page, user, api, signInAs }) => {
      const library = await seedLibrary(api(user));
      await prepare(page, 320);
      await signInAs(page, user, { route: editor.route(library) });
      await expect(page.getByTestId('edit-row')).toHaveCount(3);
      await settled(page);

      const measure = () =>
        page.evaluate((buttonIds) => {
          const problems: string[] = [];
          const width = document.documentElement.clientWidth;
          const toolbar = document.querySelector('[data-testid="edit-toolbar"]');
          if (!toolbar) return ['there is no toolbar'];
          const bar = toolbar.getBoundingClientRect();
          if (bar.left < -0.5 || bar.right > width + 0.5) problems.push(`the toolbar spans ${Math.round(bar.left)}–${Math.round(bar.right)} px of ${width}`);
          if (toolbar.scrollWidth > toolbar.clientWidth + 1) problems.push(`the toolbar holds ${toolbar.scrollWidth} px of buttons in ${toolbar.clientWidth} px`);
          const boxes = buttonIds.map((id) => {
            const button = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
            if (!button) {
              problems.push(`${id} is missing`);
              return null;
            }
            const rect = button.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) problems.push(`${id} is not visible`);
            if (rect.left < -0.5 || rect.right > width + 0.5) problems.push(`${id} is cut off by the screen: ${Math.round(rect.left)}–${Math.round(rect.right)} px of ${width}`);
            if (toolbar.contains(button) && (rect.left < bar.left - 0.5 || rect.right > bar.right + 0.5 || rect.top < bar.top - 0.5 || rect.bottom > bar.bottom + 0.5)) {
              problems.push(`${id} sticks out of the toolbar`);
            }
            if (rect.height < 40 || rect.width < 40) problems.push(`${id} is ${Math.round(rect.width)}×${Math.round(rect.height)} px: too small to tap`);
            if (button.scrollWidth > button.clientWidth + 1) problems.push(`${id}'s label does not fit the button`);
            if (!(button.getAttribute('aria-label') || button.getAttribute('title') || (button.textContent ?? '').trim())) problems.push(`${id} has no name`);
            return { id, rect };
          });
          const present = boxes.filter((box): box is { id: string; rect: DOMRect } => box !== null);
          for (let i = 0; i < present.length; i += 1) {
            for (let j = i + 1; j < present.length; j += 1) {
              const a = present[i].rect;
              const b = present[j].rect;
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
                problems.push(`${present[i].id} and ${present[j].id} overlap`);
              }
            }
          }
          const status = document.querySelector('[data-testid="edit-save-status"]');
          const statusRect = status?.getBoundingClientRect();
          if (!statusRect || statusRect.width === 0) problems.push('the save status is not visible');
          else if (statusRect.left < -0.5 || statusRect.right > width + 0.5) problems.push('the save status is cut off by the screen');
          return problems;
        }, editor.buttons);

      await expect.poll(measure, { message: 'the toolbar as it opens' }).toEqual([]);
      expect(await tools(page, 'overlaps', '[data-testid="edit-toolbar"]')).toEqual([]);

      // The same while the status reads "Saving…" and once Undo and Redo are live.
      await page.getByTestId('edit-add').click();
      await page.getByTestId('edit-shuffle').click();
      await page.getByTestId('edit-undo').click();
      await expect(page.getByTestId('edit-redo')).toBeEnabled();
      await expect.poll(measure, { message: 'the toolbar after editing' }).toEqual([]);
      await expect(page.getByTestId('edit-save-status')).toHaveAttribute('data-state', 'saved');
      await expect.poll(measure, { message: 'the toolbar once saved' }).toEqual([]);
      await expectNoOverflow(page, `the ${editor.name} editor at 320 px`);

      // Scrolled down a long way, the toolbar is still whole (it stays in reach while editing).
      await page.getByTestId('edit-row').last().scrollIntoViewIfNeeded();
      await expect.poll(async () => (await measure()).filter((problem) => !problem.includes('not visible')), { message: 'the toolbar after scrolling' }).toEqual([]);
    });
  }
});

// ───────────────────────────── dark theme ─────────────────────────────

test.describe('dark theme', () => {
  for (const width of [320, 1280] as const) {
    test(`at ${width} px in the dark theme nothing overflows on the lists, editors, creation pages, quiz and study`, async ({ page, user, api, signInAs }) => {
      test.setTimeout(150_000);
      const library = await seedLibrary(api(user));
      await page.emulateMedia({ colorScheme: 'dark' });
      await prepare(page, width);
      await signInAs(page, user, { route: '/flashcards' });
      await expect(page.getByTestId('flashcards-page')).toBeVisible();
      // Really dark: the page behind the cards is darker than the text on it.
      const theme = await page.evaluate(() => ({
        dark: document.documentElement.classList.contains('dark'),
        surface: getComputedStyle(document.documentElement).getPropertyValue('--pg-surface').trim().toUpperCase(),
      }));
      expect(theme).toEqual({ dark: true, surface: '#241E35' });

      await auditList(page, DECK_LIST, library, `dark /flashcards at ${width} px`);
      await page.goto('/quizzes');
      await expect(page.getByTestId('quizzes-page')).toBeVisible();
      await auditList(page, QUIZ_LIST, library, `dark /quizzes at ${width} px`);

      await visitWorkPages(page, library, async (name) => {
        await expectNoOverflow(page, `dark ${name} at ${width} px`);
      });
      await page.goto('/dashboard');
      await expect(page.getByTestId('stat-card')).toHaveCount(4, { timeout: STATS_TIMEOUT });
      await expectNoOverflow(page, `dark dashboard at ${width} px`);
    });
  }
});

// ───────────────────────────── dashboard ─────────────────────────────

test.describe('dashboard', () => {
  test('"Your progress" is its own section under its own heading, with aligned, equal stat cards and no sideways scroll from 320 to 1600 px', async ({
    page,
    user,
    api,
    signInAs,
  }) => {
    test.setTimeout(120_000);
    await seedLibrary(api(user));

    for (const width of WIDTHS) {
      const where = `dashboard at ${width} px`;
      await prepare(page, width);
      // A fresh load at this width, as on a device of that size.
      if (width === WIDTHS[0]) await signInAs(page, user, { route: '/dashboard' });
      else await page.goto('/dashboard');
      await expect(page.getByTestId('dashboard-page')).toBeVisible();
      await expect(page.getByTestId('stat-card'), where).toHaveCount(4, { timeout: STATS_TIMEOUT });
      await settled(page);

      const progress = page.getByTestId('progress-section');
      const resume = page.getByTestId('continue-section');
      await expect(progress.getByRole('heading', { name: 'Your progress', exact: true }), where).toBeVisible();
      await expect(resume.getByRole('heading', { name: 'Continue where you left off', exact: true }), where).toBeVisible();
      await expect(page.getByRole('region', { name: 'Your progress' }), where).toHaveCount(1);

      const problems = await page.evaluate(() => {
        const found: string[] = [];
        const progressSection = document.querySelector('[data-testid="progress-section"]') as HTMLElement;
        const continueSection = document.querySelector('[data-testid="continue-section"]') as HTMLElement;
        if (progressSection.tagName !== 'SECTION' || continueSection.tagName !== 'SECTION') found.push('the two parts are not sections');
        if (progressSection.contains(continueSection) || continueSection.contains(progressSection)) found.push('one section is inside the other');
        const a = progressSection.getBoundingClientRect();
        const b = continueSection.getBoundingClientRect();
        if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) found.push('the two sections overlap');
        if (Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom) < 8) found.push('there is no space between the two sections');

        const heading = progressSection.querySelector('h2') as HTMLElement;
        const headingRect = heading.getBoundingClientRect();
        if (parseFloat(getComputedStyle(heading).fontSize) < 18) found.push('the "Your progress" heading is not larger than body text');
        const cards = Array.from(progressSection.querySelectorAll<HTMLElement>('[data-testid="stat-card"]'));
        if (cards.some((card) => continueSection.contains(card))) found.push('a stat card is in the "Continue" section');
        const rects = cards.map((card) => card.getBoundingClientRect());
        if (rects.some((rect) => rect.top < headingRect.bottom)) found.push('a stat card is not below the heading');

        // Equal size.
        const heights = rects.map((rect) => Math.round(rect.height * 10) / 10);
        const widths = rects.map((rect) => Math.round(rect.width * 10) / 10);
        if (Math.max(...heights) - Math.min(...heights) > 0.5) found.push(`the stat cards are ${heights.join(', ')} px tall`);
        if (Math.max(...widths) - Math.min(...widths) > 0.5) found.push(`the stat cards are ${widths.join(', ')} px wide`);
        // Aligned: a grid of rows and columns, filling the section edge to edge.
        const tops = Array.from(new Set(rects.map((rect) => Math.round(rect.top * 2) / 2))).sort((x, y) => x - y);
        const lefts = Array.from(new Set(rects.map((rect) => Math.round(rect.left * 2) / 2))).sort((x, y) => x - y);
        if (tops.length * lefts.length !== cards.length) found.push(`the stat cards form ${tops.length} rows and ${lefts.length} columns`);
        if (![1, 2].includes(tops.length)) found.push(`the stat cards take ${tops.length} rows`);
        if (Math.abs(Math.min(...rects.map((rect) => rect.left)) - a.left) > 1 || Math.abs(Math.max(...rects.map((rect) => rect.right)) - a.right) > 1) {
          found.push('the stat cards do not fill the section from edge to edge');
        }
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            if (Math.min(rects[i].right, rects[j].right) - Math.max(rects[i].left, rects[j].left) > 0.5 && Math.min(rects[i].bottom, rects[j].bottom) - Math.max(rects[i].top, rects[j].top) > 0.5) {
              found.push(`stat cards ${i + 1} and ${j + 1} overlap`);
            }
          }
        }

        // Every card: a label that can be read in full, a value and a detail, in the same places.
        const labelTops: number[] = [];
        const valueTops: number[] = [];
        cards.forEach((card, index) => {
          const box = rects[index];
          const name = card.getAttribute('data-stat') ?? `card ${index + 1}`;
          const label = card.querySelector('p');
          const value = card.querySelector('[data-testid="stat-value"]') as HTMLElement | null;
          const detail = card.querySelector('[data-testid="stat-detail"]') as HTMLElement | null;
          const labelText = (label?.textContent ?? '').trim();
          if (!label || labelText.length < 3) {
            found.push(`${name} has no label`);
            return;
          }
          const labelRect = label.getBoundingClientRect();
          if (labelRect.width === 0 || labelRect.height === 0) found.push(`${name}'s label is not visible`);
          if (label.scrollWidth > label.clientWidth + 1 || label.scrollHeight > label.clientHeight + 1) found.push(`${name}'s label "${labelText}" is cut off`);
          if (parseFloat(getComputedStyle(label).fontSize) < 12) found.push(`${name}'s label is smaller than 12 px`);
          if (!value || (value.textContent ?? '').trim() === '') found.push(`${name} has no value`);
          else if (value.scrollWidth > value.clientWidth + 1) found.push(`${name}'s value "${value.textContent}" is cut off`);
          if (detail && detail.scrollWidth > detail.clientWidth + 1) found.push(`${name}'s detail "${detail.textContent}" is cut off`);
          for (const part of Array.from(card.querySelectorAll('*'))) {
            const rect = part.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) {
              found.push(`${name}: <${part.tagName.toLowerCase()}> sticks out of its card`);
            }
          }
          labelTops.push(Math.round((labelRect.top - box.top) * 2) / 2);
          if (value) valueTops.push(Math.round((value.getBoundingClientRect().top - box.top) * 2) / 2);
        });
        if (new Set(labelTops).size > 1) found.push(`the labels sit at different heights in their cards: ${labelTops.join(', ')}`);
        if (new Set(valueTops).size > 1) found.push(`the values sit at different heights in their cards: ${valueTops.join(', ')}`);
        return found;
      });
      expect(problems, where).toEqual([]);

      const labels = await progress.getByTestId('stat-card').evaluateAll((cards) => cards.map((card) => (card.querySelector('p')?.textContent ?? '').trim()));
      expect(new Set(labels).size, `${where}: four different labels (${labels.join(' | ')})`).toBe(4);
      await expectNoOverflow(page, where);
      expect(await tools(page, 'overlaps', '[data-testid="dashboard-page"]'), `${where}: no two controls overlap`).toEqual([]);
    }
  });
});

// ───────────────────────────── readability ─────────────────────────────

/** WCAG 2 relative luminance and contrast ratio. */
function luminance([r, g, b]: readonly number[]): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: readonly number[], b: readonly number[]): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** The lowest contrast the text has against any colour that can be behind it. */
function worstContrast(sample: TextSample): number {
  return Math.min(
    ...sample.backgrounds.map((background) => {
      const alpha = sample.color[3];
      const drawn = [0, 1, 2].map((index) => sample.color[index] * alpha + background[index] * (1 - alpha));
      return contrastRatio(drawn, background);
    }),
  );
}

test.describe('the contrast arithmetic itself', () => {
  test('matches the published WCAG examples', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([255, 255, 255], [255, 255, 255])).toBeCloseTo(1, 5);
    // #767676 on white is the well-known lightest grey that passes 4.5:1; #777777 fails.
    expect(contrastRatio([0x76, 0x76, 0x76], [255, 255, 255])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio([0x77, 0x77, 0x77], [255, 255, 255])).toBeLessThan(4.5);
    // Half-transparent black on white is mid grey.
    expect(worstContrast({ what: '', color: [0, 0, 0, 0.5], backgrounds: [[255, 255, 255]] })).toBeCloseTo(contrastRatio([127.5, 127.5, 127.5], [255, 255, 255]), 5);
  });
});

/** Every signed-in page a student works on, each shown with real content. */
async function visitAppPages(page: Page, library: Library, check: (name: string) => Promise<void>): Promise<void> {
  await page.goto('/dashboard');
  await expect(page.getByTestId('stat-card')).toHaveCount(4, { timeout: STATS_TIMEOUT });
  await check('the dashboard');
  for (const list of [DECK_LIST, QUIZ_LIST]) {
    await page.goto(list.route);
    for (const view of ['grid', 'list'] as const) {
      await showView(page, list, view, library);
      await check(`${list.route} in ${view} view`);
    }
  }
  await visitWorkPages(page, library, (name) => check(name));
  await page.goto('/profile');
  await expect(page.getByRole('heading', { name: 'Profile Settings' })).toBeVisible();
  await check('the profile page');
  await page.goto('/settings');
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await check('the settings page');
}

test.describe('readability', () => {
  for (const width of [375, 1280] as const) {
    test(`at ${width} px no icon is larger than 48 px and no image or logo larger than 240 px on any app page`, async ({ page, user, api, signInAs }) => {
      test.setTimeout(120_000);
      const library = await seedLibrary(api(user));
      await prepare(page, width);
      await signInAs(page, user, { route: '/dashboard' });
      const seen: string[] = [];
      await visitAppPages(page, library, async (name) => {
        await settled(page);
        expect(await tools(page, 'sizes'), `${name} at ${width} px`).toEqual([]);
        seen.push(name);
      });
      expect(seen.length).toBeGreaterThanOrEqual(15);
    });
  }

  test('empty lists and the empty dashboard have no oversized icon or image either', async ({ page, user, signInAs }) => {
    await prepare(page, 1280);
    await signInAs(page, user, { route: '/flashcards' });
    await expect(page.getByTestId('decks-empty')).toBeVisible();
    await settled(page);
    expect(await tools(page, 'sizes'), 'empty /flashcards').toEqual([]);
    await page.goto('/quizzes');
    await expect(page.getByTestId('quizzes-empty')).toBeVisible();
    await settled(page);
    expect(await tools(page, 'sizes'), 'empty /quizzes').toEqual([]);
    await page.goto('/dashboard');
    await expect(page.getByTestId('continue-empty')).toBeVisible();
    await expect(page.getByTestId('stat-card')).toHaveCount(4, { timeout: STATS_TIMEOUT });
    await settled(page);
    expect(await tools(page, 'sizes'), 'empty dashboard').toEqual([]);
    await expectNoOverflow(page, 'empty dashboard');
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`secondary text has a contrast of at least 4.5:1 against what is behind it in the ${scheme} theme`, async ({ page, user, api, signInAs }) => {
      test.setTimeout(120_000);
      const library = await seedLibrary(api(user));
      await page.emulateMedia({ colorScheme: scheme });
      await prepare(page, 1280);
      await signInAs(page, user, { route: '/dashboard' });
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark');

      let checked = 0;
      const tooFaint: string[] = [];
      const unreadable: string[] = [];
      await visitAppPages(page, library, async (name) => {
        await settled(page);
        const { samples, unknown } = await tools(page, 'secondaryText');
        unreadable.push(...unknown.map((entry) => `${name}: ${entry}`));
        for (const sample of samples) {
          checked += 1;
          const ratio = worstContrast(sample);
          if (ratio < 4.5) {
            tooFaint.push(
              `${name}: ${sample.what} is ${ratio.toFixed(2)}:1 — text rgba(${sample.color.map((part) => Math.round(part * 100) / 100).join(', ')}) on rgb(${sample.backgrounds
                .map((background) => background.map(Math.round).join(', '))
                .join(' / ')})`,
            );
          }
        }
      });
      expect(tooFaint, `secondary text that is too faint in the ${scheme} theme`).toEqual([]);
      expect(unreadable, 'secondary text whose background could not be worked out').toEqual([]);
      // The check really looked at secondary text on these pages.
      expect(checked).toBeGreaterThan(20);
    });
  }
});
