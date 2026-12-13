import { describe, it, expect } from 'vitest';
import { TUTOR_HISTORY_BREAKPOINT, tutorDraftKey, tutorLayoutFor } from './tutorLayout';

describe('tutorLayoutFor', () => {
  it('puts the history behind the burger button below 768 px of section width', () => {
    expect(TUTOR_HISTORY_BREAKPOINT).toBe(768);
    expect(tutorLayoutFor(767)).toBe('drawer');
    expect(tutorLayoutFor(767.5)).toBe('drawer');
    expect(tutorLayoutFor(320)).toBe('drawer');
  });

  it('shows the history as a side panel at 768 px and wider', () => {
    expect(tutorLayoutFor(768)).toBe('panel');
    expect(tutorLayoutFor(769)).toBe('panel');
    expect(tutorLayoutFor(1440)).toBe('panel');
  });

  it('treats a section that has not been measured yet as narrow', () => {
    expect(tutorLayoutFor(0)).toBe('drawer');
  });
});

describe('tutorDraftKey', () => {
  it('is per conversation, and "new" before the conversation has an id', () => {
    expect(tutorDraftKey('c0ffee')).toBe('tutor-draft:c0ffee');
    expect(tutorDraftKey(null)).toBe('tutor-draft:new');
    expect(tutorDraftKey(undefined)).toBe('tutor-draft:new');
    expect(tutorDraftKey('temp-1700000000000')).toBe('tutor-draft:new');
  });
});
