import { describe, it, expect } from 'vitest';
import {
  NETWORK_ERROR_MESSAGE,
  SERVICE_UNAVAILABLE_MESSAGE,
  describeApiError,
  messageForResponse,
  parseRetryAfterSeconds,
  rateLimitMessage,
  retryAfterFromResponse,
} from '../apiErrors';

describe('rate-limit wording', () => {
  it('turns Retry-After seconds into whole minutes, rounding up', () => {
    expect(rateLimitMessage(900)).toBe('Too many attempts. Try again in 15 minutes.');
    expect(rateLimitMessage(61)).toBe('Too many attempts. Try again in 2 minutes.');
    expect(rateLimitMessage(60)).toBe('Too many attempts. Try again in 1 minute.');
    expect(rateLimitMessage(5)).toBe('Too many attempts. Try again in 1 minute.');
    expect(rateLimitMessage(0)).toBe('Too many attempts. Try again in 1 minute.');
  });

  it('still says something useful when the server gave no time', () => {
    expect(rateLimitMessage(null)).toBe('Too many attempts. Try again in a few minutes.');
  });

  it('parses delta-seconds and HTTP dates', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfterSeconds('120', now)).toBe(120);
    expect(parseRetryAfterSeconds(' 30 ', now)).toBe(30);
    expect(parseRetryAfterSeconds('Thu, 01 Jan 2026 00:05:00 GMT', now)).toBe(300);
    expect(parseRetryAfterSeconds('Wed, 31 Dec 2025 23:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfterSeconds('soon', now)).toBeNull();
    expect(parseRetryAfterSeconds('', now)).toBeNull();
    expect(parseRetryAfterSeconds(undefined, now)).toBeNull();
    expect(parseRetryAfterSeconds(-5, now)).toBeNull();
  });

  it('reads the wait from fetch Headers, a plain header record, or the body', () => {
    expect(retryAfterFromResponse(new Headers({ 'Retry-After': '600' }))).toBe(600);
    expect(retryAfterFromResponse({ 'retry-after': '90' })).toBe(90);
    expect(retryAfterFromResponse({ 'ratelimit-reset': '45' })).toBe(45);
    expect(retryAfterFromResponse({}, { error: { retryAfter: 240 } })).toBe(240);
    expect(retryAfterFromResponse(undefined, { retryAfter: '30' })).toBe(30);
    expect(retryAfterFromResponse(undefined, undefined)).toBeNull();
  });
});

describe('messageForResponse', () => {
  it('uses Retry-After for a 429', () => {
    expect(messageForResponse(429, { error: { message: 'Too many requests' } }, { 'retry-after': '900' })).toBe(
      'Too many attempts. Try again in 15 minutes.',
    );
  });

  it("uses the server's message when there is one", () => {
    expect(messageForResponse(400, { error: { message: 'That deck name is taken.' } })).toBe('That deck name is taken.');
    expect(messageForResponse(409, { message: 'Already exists' })).toBe('Already exists');
    expect(messageForResponse(400, { error: 'Bad thing' })).toBe('Bad thing');
  });

  it('always says the same thing for a 503, whatever the body says', () => {
    expect(messageForResponse(503, { error: { message: 'The service is temporarily unavailable. Please try again.' } })).toBe(
      SERVICE_UNAVAILABLE_MESSAGE,
    );
  });

  it('gives a specific sentence for every status when the server sent no message', () => {
    const statuses = [400, 401, 403, 404, 408, 409, 413, 429, 500, 502, 504];
    const sentences = statuses.map((status) => messageForResponse(status, undefined));
    sentences.forEach((sentence) => {
      expect(sentence.length).toBeGreaterThan(15);
      expect(sentence).not.toMatch(/an error occurred/i);
    });
  });
});

describe('describeApiError', () => {
  it('describes an axios-style response error', () => {
    expect(describeApiError({ isAxiosError: true, response: { status: 404, data: {} } })).toBe(
      "We couldn't find what you were looking for.",
    );
  });

  it('describes an axios-style network error', () => {
    expect(describeApiError({ isAxiosError: true, request: {}, message: 'Network Error' })).toBe(NETWORK_ERROR_MESSAGE);
  });

  it('describes a failed fetch', () => {
    expect(describeApiError(new TypeError('Failed to fetch'))).toBe(NETWORK_ERROR_MESSAGE);
  });

  it('prefers an explicit user message', () => {
    expect(describeApiError({ userMessage: 'Too many attempts. Try again in 3 minutes.' })).toBe(
      'Too many attempts. Try again in 3 minutes.',
    );
  });

  it('falls back to an Error message', () => {
    expect(describeApiError(new Error('Choose a level'))).toBe('Choose a level');
  });
});
