/**
 * The Tutor lays itself out by the width of its own section (the page area
 * next to the navigation sidebar), not by the viewport: a 1024 px window with
 * the sidebar open leaves the Tutor well under 768 px, and collapsing the
 * sidebar gives that room back.
 */
export const TUTOR_HISTORY_BREAKPOINT = 768;

export type TutorLayout = 'drawer' | 'panel';

/**
 * Narrower than the breakpoint: the conversation history sits behind the
 * burger button and opens as a drawer. At the breakpoint and wider it is a
 * side panel. A width of 0 means "not measured yet" and is treated as narrow,
 * so the conversation always has the full width before the first measurement.
 */
export function tutorLayoutFor(sectionWidth: number): TutorLayout {
  return sectionWidth >= TUTOR_HISTORY_BREAKPOINT ? 'panel' : 'drawer';
}

/** Draft key for the half-typed message of a conversation (`new` before it has an id). */
export function tutorDraftKey(conversationId: string | null | undefined): string {
  const saved = conversationId && !conversationId.startsWith('temp-') ? conversationId : 'new';
  return `tutor-draft:${saved}`;
}
