/**
 * Accent colour classes, spelled out in full.
 *
 * Tailwind only generates a class it can find as a complete string in the
 * source, so `shadow-clay-${color}` never makes it into the build. Every
 * accent-dependent class the dashboard, settings and profile screens use is
 * listed here instead.
 */
export type Accent = 'coral' | 'yellow' | 'teal' | 'lilac';

export interface AccentClasses {
  /** Solid fill, e.g. an icon tile or a progress bar. */
  bg: string;
  /** Clay drop shadow in the accent colour. */
  shadow: string;
  /** The lifted shadow used on hover for links and buttons. */
  shadowHover: string;
  text: string;
}

export const ACCENT_CLASSES: Record<Accent, AccentClasses> = {
  coral: {
    bg: 'bg-pg-coral',
    shadow: 'shadow-clay-coral',
    shadowHover: 'hover:shadow-clay-coral-hover',
    text: 'text-pg-coral',
  },
  yellow: {
    bg: 'bg-pg-yellow',
    shadow: 'shadow-clay-yellow',
    shadowHover: 'hover:shadow-clay-yellow-hover',
    text: 'text-pg-yellow',
  },
  teal: {
    bg: 'bg-pg-teal',
    shadow: 'shadow-clay-teal',
    shadowHover: 'hover:shadow-clay-teal-hover',
    text: 'text-pg-teal',
  },
  lilac: {
    bg: 'bg-pg-lilac',
    shadow: 'shadow-clay-lilac',
    shadowHover: 'hover:shadow-clay-lilac-hover',
    text: 'text-pg-lilac',
  },
};

const ACCENT_ORDER: Accent[] = ['coral', 'yellow', 'teal', 'lilac'];

/** Cycles through the accents for lists of unknown length. */
export function accentAt(index: number): AccentClasses {
  return ACCENT_CLASSES[ACCENT_ORDER[((index % ACCENT_ORDER.length) + ACCENT_ORDER.length) % ACCENT_ORDER.length]];
}
