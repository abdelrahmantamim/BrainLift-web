import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { API_BASE_URL } from '@/config/constants';

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

function flags(webLoginEnabled: boolean): Response {
  return new Response(
    JSON.stringify({ flags: [{ id: 'web-login-enabled', name: 'Web login', description: '', enabled: webLoginEnabled }] }),
    { status: 200 },
  );
}

/** A fresh service, as on a page load, reading whatever is in localStorage. */
async function load() {
  vi.resetModules();
  const { featureFlagsService } = await import('../featureFlags.service');
  const { useFeatureFlags } = await import('@/hooks/useFeatureFlags');
  return { featureFlagsService, useFeatureFlags };
}

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('feature flags offline', () => {
  it('defaults to enabled when the server has never answered and cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const { featureFlagsService } = await load();

    expect(featureFlagsService.getCachedFlags()).toBeNull();
    expect(await featureFlagsService.isWebLoginEnabled()).toBe(true);
    // A failure is not an answer: nothing is remembered.
    expect(localStorage.getItem('brainlift:feature-flags')).toBeNull();
  });

  it.each([500, 503])('defaults to enabled on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(new Response('{}', { status }));
    const { featureFlagsService } = await load();

    expect(await featureFlagsService.isWebLoginEnabled()).toBe(true);
  });

  it('remembers the last answer across visits and uses it when offline', async () => {
    fetchMock.mockResolvedValueOnce(flags(false));
    const first = await load();
    expect(await first.featureFlagsService.isWebLoginEnabled()).toBe(false);
    expect(fetchMock.mock.calls[0][0]).toBe(`${API_BASE_URL}/feature-flags`);

    // Next visit, days later, with no connection.
    const stored = JSON.parse(localStorage.getItem('brainlift:feature-flags') ?? '{}');
    localStorage.setItem('brainlift:feature-flags', JSON.stringify({ ...stored, timestamp: Date.now() - 7 * 24 * 60 * 60 * 1000 }));
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const second = await load();

    expect(second.featureFlagsService.getCachedFlags()).toEqual({ 'web-login-enabled': false });
    expect(await second.featureFlagsService.isWebLoginEnabled()).toBe(false);
  });

  it('refreshes a stale answer when the server is reachable again', async () => {
    localStorage.setItem('brainlift:feature-flags', JSON.stringify({ flags: { 'web-login-enabled': false }, timestamp: 1 }));
    fetchMock.mockResolvedValue(flags(true));
    const { featureFlagsService } = await load();

    expect(await featureFlagsService.isWebLoginEnabled()).toBe(true);
    expect(JSON.parse(localStorage.getItem('brainlift:feature-flags') ?? '{}').flags).toEqual({ 'web-login-enabled': true });
  });

  it('shares one request between callers and does not ask again while the answer is fresh', async () => {
    fetchMock.mockResolvedValue(flags(true));
    const { featureFlagsService } = await load();

    await Promise.all([featureFlagsService.isWebLoginEnabled(), featureFlagsService.getAllFlags(), featureFlagsService.getFlag('x')]);
    await featureFlagsService.isWebLoginEnabled();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up on a hanging request instead of blocking the app', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );
    const { featureFlagsService } = await load();

    const pending = featureFlagsService.isWebLoginEnabled();
    await vi.advanceTimersByTimeAsync(5000);

    expect(await pending).toBe(true);
  });

  it('ignores a corrupt stored value', async () => {
    localStorage.setItem('brainlift:feature-flags', '{not json');
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const { featureFlagsService } = await load();

    expect(featureFlagsService.getCachedFlags()).toBeNull();
    expect(await featureFlagsService.isWebLoginEnabled()).toBe(true);
  });
});

describe('useFeatureFlags', () => {
  it('does not wait for the network when a value is remembered', async () => {
    localStorage.setItem('brainlift:feature-flags', JSON.stringify({ flags: { 'web-login-enabled': true }, timestamp: 1 }));
    fetchMock.mockImplementation(() => new Promise(() => {})); // never answers
    const { useFeatureFlags } = await load();

    const { result } = renderHook(() => useFeatureFlags());

    expect(result.current.isLoading).toBe(false);
    expect(result.current.isWebLoginEnabled).toBe(true);
  });

  it('waits on a first visit, then defaults to enabled when the request fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const { useFeatureFlags } = await load();

    const { result } = renderHook(() => useFeatureFlags());
    expect(result.current.isLoading).toBe(true);

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.isWebLoginEnabled).toBe(true);
  });

  it('applies a fresh answer that differs from the remembered one', async () => {
    localStorage.setItem('brainlift:feature-flags', JSON.stringify({ flags: { 'web-login-enabled': true }, timestamp: 1 }));
    fetchMock.mockResolvedValue(flags(false));
    const { useFeatureFlags } = await load();

    const { result } = renderHook(() => useFeatureFlags());
    expect(result.current.isWebLoginEnabled).toBe(true);

    await waitFor(() => expect(result.current.isWebLoginEnabled).toBe(false));
  });
});
