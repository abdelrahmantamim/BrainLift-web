import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { detectInstallPlatform, resetInstallPromptForTests, useInstallPrompt } from './useInstallPrompt';

type Outcome = 'accepted' | 'dismissed';

function fireBeforeInstallPrompt(outcome: Outcome | Error = 'accepted') {
  const event = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
    prompt: ReturnType<typeof vi.fn>;
    userChoice: Promise<{ outcome: Outcome }>;
  };
  event.prompt = vi.fn(() => (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve()));
  event.userChoice = outcome instanceof Error ? new Promise(() => {}) : Promise.resolve({ outcome });
  window.dispatchEvent(event);
  return event;
}

function setStandalone(standalone: boolean) {
  vi.mocked(window.matchMedia).mockImplementation(
    (query: string) =>
      ({
        matches: standalone && query === '(display-mode: standalone)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

describe('useInstallPrompt', () => {
  beforeEach(() => {
    setStandalone(false);
    resetInstallPromptForTests();
  });

  afterEach(() => {
    // Unmount first: the reset notifies subscribers.
    cleanup();
    setStandalone(false);
    resetInstallPromptForTests();
  });

  it('has nothing to offer until the browser says so', async () => {
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.canPrompt).toBe(false);
    expect(result.current.installed).toBe(false);
    await expect(result.current.prompt()).resolves.toBe('unavailable');
  });

  it('keeps an event that fired before any component mounted', () => {
    const event = fireBeforeInstallPrompt();
    // The app shows its own install button instead of the browser's mini-infobar.
    expect(event.defaultPrevented).toBe(true);

    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.canPrompt).toBe(true);
  });

  it('updates a mounted component when the event arrives later', () => {
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.canPrompt).toBe(false);
    act(() => {
      fireBeforeInstallPrompt();
    });
    expect(result.current.canPrompt).toBe(true);
  });

  it('reports an accepted prompt and counts the app as installed', async () => {
    const event = fireBeforeInstallPrompt('accepted');
    const { result } = renderHook(() => useInstallPrompt());

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.prompt();
    });

    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('accepted');
    expect(result.current.installed).toBe(true);
    expect(result.current.canPrompt).toBe(false);
  });

  it('reports a dismissed prompt and cannot reuse the event', async () => {
    const event = fireBeforeInstallPrompt('dismissed');
    const { result } = renderHook(() => useInstallPrompt());

    let first: string | undefined;
    let second: string | undefined;
    await act(async () => {
      first = await result.current.prompt();
      second = await result.current.prompt();
    });

    expect(first).toBe('dismissed');
    // The browser allows one prompt() per event.
    expect(second).toBe('unavailable');
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(result.current.installed).toBe(false);
    expect(result.current.canPrompt).toBe(false);
  });

  it('answers "unavailable" when the browser refuses to show the prompt', async () => {
    fireBeforeInstallPrompt(new Error('not allowed'));
    const { result } = renderHook(() => useInstallPrompt());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.prompt();
    });
    expect(outcome).toBe('unavailable');
  });

  it('tracks appinstalled', () => {
    fireBeforeInstallPrompt();
    const { result } = renderHook(() => useInstallPrompt());
    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });
    expect(result.current.installed).toBe(true);
    expect(result.current.canPrompt).toBe(false);
  });

  it('detects a standalone window as installed', () => {
    setStandalone(true);
    resetInstallPromptForTests();
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.installed).toBe(true);
  });

  it('detects an iOS home-screen app as installed', () => {
    Object.defineProperty(window.navigator, 'standalone', { value: true, configurable: true });
    try {
      resetInstallPromptForTests();
      const { result } = renderHook(() => useInstallPrompt());
      expect(result.current.installed).toBe(true);
    } finally {
      delete (window.navigator as Navigator & { standalone?: boolean }).standalone;
    }
  });

  it('keeps the same prompt function between renders', () => {
    const { result, rerender } = renderHook(() => useInstallPrompt());
    const first = result.current.prompt;
    rerender();
    expect(result.current.prompt).toBe(first);
  });
});

describe('detectInstallPlatform', () => {
  const cases: Array<[string, string, number, string]> = [
    ['iPhone Safari', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', 5, 'ios'],
    ['Chrome on iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0 Mobile/15E148 Safari/604.1', 5, 'ios'],
    ['iPad pretending to be a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 5, 'ios'],
    ['Android Chrome', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36', 5, 'android'],
    ['Android Firefox', 'Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0', 5, 'android'],
    ['Windows Chrome', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 0, 'desktop-chromium'],
    ['Windows Edge', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0', 0, 'desktop-chromium'],
    ['Mac Safari', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 0, 'desktop-safari'],
    ['Desktop Firefox', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0', 0, 'firefox'],
    ['something else', 'curl/8.0', 0, 'other'],
  ];

  it.each(cases)('%s', (_name, userAgent, touchPoints, expected) => {
    expect(detectInstallPlatform(userAgent, touchPoints)).toBe(expected);
  });
});
