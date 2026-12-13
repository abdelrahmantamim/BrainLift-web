import type { SelectOption } from '@/components/ui/Select';

/** The categories offered when a deck is made or edited by hand. */
export const DECK_CATEGORIES: SelectOption[] = [
  { value: 'general', label: 'General' },
  { value: 'science', label: 'Science' },
  { value: 'math', label: 'Math' },
  { value: 'history', label: 'History' },
  { value: 'language', label: 'Language' },
  { value: 'programming', label: 'Programming' },
];

export function categoryLabel(value: string | null | undefined): string {
  if (!value) return '';
  const known = DECK_CATEGORIES.find((option) => option.value === value);
  if (known) return known.label;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Options for a category dropdown. Generated and imported decks can carry a
 * category that is not in the list; it is added so the dropdown shows what
 * the deck really has instead of silently changing it.
 */
export function categoryOptions(current?: string | null): SelectOption[] {
  if (!current || DECK_CATEGORIES.some((option) => option.value === current)) return DECK_CATEGORIES;
  return [...DECK_CATEGORIES, { value: current, label: categoryLabel(current) }];
}
