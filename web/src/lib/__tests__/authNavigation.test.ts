import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearIntendedPath,
  peekIntendedPath,
  rememberIntendedPath,
  resolveNextPath,
  sanitizeNextPath,
} from '../authNavigation';

describe('sanitizeNextPath', () => {
  it('keeps a same-origin path with its query and hash', () => {
    expect(sanitizeNextPath('/flashcards/abc/study?card=3#back')).toBe('/flashcards/abc/study?card=3#back');
    expect(sanitizeNextPath('/dashboard')).toBe('/dashboard');
  });

  it.each([
    ['absolute URL', 'https://evil.example/steal'],
    ['protocol-relative', '//evil.example/steal'],
    ['backslash protocol-relative', '/\\evil.example/steal'],
    ['backslash later in the path', '/\\/evil.example'],
    ['scheme without slashes', 'javascript:alert(1)'],
    ['data URL', 'data:text/html,<script>alert(1)</script>'],
    ['relative without a leading slash', 'dashboard'],
    ['tab smuggled into the scheme separator', '/\t/evil.example'],
    ['newline smuggled into the path', '/\n/evil.example'],
    ['encoded then absolute', ' https://evil.example'],
    ['empty', ''],
    ['not a string', 42],
    ['null', null],
    ['undefined', undefined],
    ['an object', { pathname: '/dashboard' }],
  ])('rejects %s', (_label, value) => {
    expect(sanitizeNextPath(value)).toBeNull();
  });

  it('rejects the auth pages themselves so sign-in can never loop', () => {
    expect(sanitizeNextPath('/auth/login')).toBeNull();
    expect(sanitizeNextPath('/auth/callback#code=abc')).toBeNull();
    expect(sanitizeNextPath('/auth/complete-profile?next=/files')).toBeNull();
    // A page that merely starts with the same letters is fine.
    expect(sanitizeNextPath('/authors')).toBe('/authors');
  });

  it('rejects absurdly long values', () => {
    expect(sanitizeNextPath(`/${'a'.repeat(3000)}`)).toBeNull();
  });

  it('normalises dot segments instead of trusting them', () => {
    expect(sanitizeNextPath('/files/../auth/login')).toBeNull();
    expect(sanitizeNextPath('/files/../quizzes')).toBe('/quizzes');
  });
});

describe('remembered path', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('remembers, returns and clears the intended page', () => {
    rememberIntendedPath('/quiz/q1/take?resume=1');
    expect(peekIntendedPath()).toBe('/quiz/q1/take?resume=1');
    clearIntendedPath();
    expect(peekIntendedPath()).toBeNull();
  });

  it('never stores an unsafe value', () => {
    rememberIntendedPath('//evil.example');
    expect(peekIntendedPath()).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('ignores an unsafe value planted directly in sessionStorage', () => {
    sessionStorage.setItem('brainlift:intended-path', 'https://evil.example');
    expect(peekIntendedPath()).toBeNull();
    expect(resolveNextPath()).toBe('/dashboard');
  });
});

describe('resolveNextPath', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('prefers the first safe candidate, then the remembered page, then the dashboard', () => {
    expect(resolveNextPath(undefined, null)).toBe('/dashboard');

    rememberIntendedPath('/files');
    expect(resolveNextPath(undefined, null)).toBe('/files');
    expect(resolveNextPath('//evil.example', '/flashcards')).toBe('/flashcards');
    expect(resolveNextPath('https://evil.example')).toBe('/files');
  });
});
