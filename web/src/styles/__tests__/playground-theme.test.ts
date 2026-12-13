import { describe, it, expect } from 'vitest';
import { xpLevels, getLevelForXP, playgroundColors } from '../playground-theme';
// The stylesheet as text (not processed), to compare its variables with the tokens.
import css from '../../index.css?raw';

describe('xpLevels (canonical table)', () => {
  it('has 10 entries', () => {
    expect(xpLevels).toHaveLength(10);
  });

  it('xpLevels[1] matches the canonical Rising Star threshold', () => {
    expect(xpLevels[1]).toMatchObject({ level: 2, name: 'Rising Star', minXP: 200 });
  });

  it('getLevelForXP(250) resolves to Rising Star', () => {
    expect(getLevelForXP(250).name).toBe('Rising Star');
  });

  it('getLevelForXP(9999) resolves to Grandmaster', () => {
    expect(getLevelForXP(9999).name).toBe('Grandmaster');
  });

  it('getLevelForXP(10000) resolves to Legend', () => {
    expect(getLevelForXP(10000).name).toBe('Legend');
  });
});

// ───────────────────── colours: CSS variables and readability ─────────────────────


/** The --pg-* variables declared in the first block opened by `selector`. */
function cssVariables(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf('\n  }', start));
  const variables: Record<string, string> = {};
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) variables[match[1]] = match[2].trim();
  return variables;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

/** `H S% L%` (the shadcn variable format) → #rrggbb. */
function hslToHex(value: string): string {
  const [h, s, l] = value.split(/\s+/).map((part) => parseFloat(part));
  const saturation = s / 100;
  const lightness = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => lightness - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return `#${[0, 8, 4].map((n) => Math.round(channel(n) * 255).toString(16).padStart(2, '0')).join('')}`;
}

const AA_BODY_TEXT = 4.5;

describe('playgroundColors mirror the CSS variables', () => {
  const light = cssVariables(':root');
  const dark = cssVariables('.dark');

  it.each([
    ['light', light, playgroundColors.light, playgroundColors.light.bgCream, playgroundColors.light.cardWhite],
    ['dark', dark, playgroundColors.dark, playgroundColors.dark.bgDark, playgroundColors.dark.cardDark],
  ] as const)('%s palette', (_mode, variables, colors, background, surface) => {
    const same = (variable: string, expected: string) => expect(variables[variable].toLowerCase()).toBe(expected.toLowerCase());
    same('--pg-cream', background);
    same('--pg-surface', surface);
    same('--pg-text', colors.textPrimary);
    same('--pg-text-secondary', colors.textSecondary);
    same('--pg-coral', colors.coral);
    same('--pg-yellow', colors.yellow);
    same('--pg-teal', colors.teal);
    same('--pg-lilac', colors.lilac);
    same('--pg-navy', colors.navy);
    same('--pg-indigo', colors.indigo);
  });

  it('declares the matching color-scheme so native controls follow the theme', () => {
    expect(light['color-scheme'] ?? css.match(/:root \{[\s\S]*?color-scheme:\s*(\w+);/)?.[1]).toBe('light');
    expect(css.match(/\.dark \{\s*color-scheme:\s*(\w+);/)?.[1]).toBe('dark');
  });
});

describe('text contrast (WCAG AA, body size)', () => {
  const modes = [
    ['light', playgroundColors.light, [playgroundColors.light.bgCream, playgroundColors.light.cardWhite], cssVariables(':root')],
    ['dark', playgroundColors.dark, [playgroundColors.dark.bgDark, playgroundColors.dark.cardDark], cssVariables('.dark')],
  ] as const;

  it.each(modes)('%s: primary and secondary text on the page and card surfaces', (_mode, colors, surfaces) => {
    for (const surface of surfaces) {
      expect(contrast(colors.textPrimary, surface)).toBeGreaterThanOrEqual(AA_BODY_TEXT);
      expect(contrast(colors.textSecondary, surface)).toBeGreaterThanOrEqual(AA_BODY_TEXT);
    }
  });

  it.each(modes)('%s: link colour on the page and card surfaces', (_mode, colors, surfaces) => {
    for (const surface of surfaces) expect(contrast(colors.indigo, surface)).toBeGreaterThanOrEqual(AA_BODY_TEXT);
  });

  it.each(modes)('%s: the shadcn muted-foreground token on its backgrounds', (_mode, _colors, _surfaces, variables) => {
    const mutedText = hslToHex(variables['--muted-foreground']);
    for (const token of ['--background', '--card', '--muted']) {
      expect(contrast(mutedText, hslToHex(variables[token]))).toBeGreaterThanOrEqual(AA_BODY_TEXT);
    }
  });

  it('keeps the two secondary-text tokens in step in light mode', () => {
    const variables = cssVariables(':root');
    expect(hslToHex(variables['--muted-foreground'])).toBe(variables['--pg-text-secondary'].toLowerCase());
    expect(hslToHex(variables['--text-muted'])).toBe(variables['--pg-text-secondary'].toLowerCase());
  });
});
