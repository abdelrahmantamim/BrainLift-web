import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserPlatform, describeDevice, getDeviceId, randomUuid } from '../platform';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('device identity', () => {
  it('creates one id per browser profile and keeps it', () => {
    const first = getDeviceId();
    expect(first).toMatch(UUID);
    expect(getDeviceId()).toBe(first);
    expect(localStorage.getItem('brainlift:device-id')).toBe(first);
  });

  it('still gives a stable id when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const id = getDeviceId();
    expect(id).toMatch(UUID);
    expect(getDeviceId()).toBe(id);
  });

  it('makes ids without crypto.randomUUID (plain-http dev server)', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) });
    expect(randomUuid()).toMatch(UUID);
  });

  it.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'Chrome on Windows'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', 'Safari on Mac'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.0.0 Mobile/15E148 Safari/604.1', 'Chrome on iPhone'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox on Linux'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'Chrome on ChromeOS'],
    ['', 'Browser'],
  ])('labels %s as "%s"', (userAgent, label) => {
    expect(describeDevice(userAgent)).toBe(label);
  });
});

describe('browser platform', () => {
  it('reports hidden on pagehide and on visibilitychange → hidden; visible on the way back', () => {
    const platform = createBrowserPlatform();
    const hidden = vi.fn();
    const visible = vi.fn();
    const offHidden = platform.onHidden(hidden);
    const offVisible = platform.onVisible(visible);
    const state = vi.spyOn(document, 'visibilityState', 'get');

    window.dispatchEvent(new Event('pagehide'));
    expect(hidden).toHaveBeenCalledTimes(1);

    state.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(hidden).toHaveBeenCalledTimes(2);
    expect(visible).not.toHaveBeenCalled();

    state.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(visible).toHaveBeenCalledTimes(1);
    expect(hidden).toHaveBeenCalledTimes(2);

    offHidden();
    offVisible();
    window.dispatchEvent(new Event('pagehide'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(hidden).toHaveBeenCalledTimes(2);
    expect(visible).toHaveBeenCalledTimes(1);
  });

  it('forwards online and offline events and reads navigator.onLine', () => {
    const platform = createBrowserPlatform();
    const online = vi.fn();
    const offline = vi.fn();
    const offOnline = platform.onOnline(online);
    const offOffline = platform.onOffline(offline);
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    expect([online.mock.calls.length, offline.mock.calls.length]).toEqual([1, 1]);
    offOnline();
    offOffline();

    const onLine = vi.spyOn(navigator, 'onLine', 'get');
    onLine.mockReturnValue(false);
    expect(platform.isOnline()).toBe(false);
    onLine.mockReturnValue(true);
    expect(platform.isOnline()).toBe(true);
  });

  it('has no lock when the browser has no Web Locks, and uses them when it does', async () => {
    expect(createBrowserPlatform().lock).toBeUndefined(); // jsdom has none
    const request = vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn());
    vi.stubGlobal('navigator', { locks: { request }, onLine: true, userAgent: '' });
    const platform = createBrowserPlatform();
    expect(await platform.lock!('brainlift-sync-u1', async () => 'done')).toBe('done');
    expect(request).toHaveBeenCalledWith('brainlift-sync-u1', expect.any(Function));
  });
});
