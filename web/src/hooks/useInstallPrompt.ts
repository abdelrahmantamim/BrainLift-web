import { useCallback, useSyncExternalStore } from 'react';

/** Chromium's install event. Not in lib.dom.d.ts because it is not a standard. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export type InstallPlatform = 'ios' | 'android' | 'desktop-chromium' | 'desktop-safari' | 'firefox' | 'other';
export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

export interface InstallPrompt {
  /** The browser offered an install prompt and it has not been used yet. */
  canPrompt: boolean;
  /** Running as an installed app (standalone window), or installed during this visit. */
  installed: boolean;
  /** For choosing manual instructions when `canPrompt` is false (iOS: Share → Add to Home Screen). */
  platform: InstallPlatform;
  /** Shows the browser's install dialog. Must be called from a click or key handler. */
  prompt: () => Promise<InstallOutcome>;
}

interface Snapshot {
  canPrompt: boolean;
  installed: boolean;
}

// The browser fires `beforeinstallprompt` once, early, and never again for the
// page. A component that mounts later (Settings, a banner after sign-in) would
// miss it, so the event is captured here when the module is first imported and
// kept until it is used.
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installedThisVisit = false;
let snapshot: Snapshot = { canPrompt: false, installed: false };
const listeners = new Set<() => void>();

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const displayModes = ['standalone', 'window-controls-overlay', 'minimal-ui', 'fullscreen'];
  const byDisplayMode =
    typeof window.matchMedia === 'function' && displayModes.some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches);
  // iOS Safari's own flag for a home-screen web app; it does not support display-mode there on older versions.
  const byNavigator = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return byDisplayMode || byNavigator;
}

function refresh(): void {
  const next: Snapshot = { canPrompt: deferredPrompt !== null, installed: installedThisVisit || isStandalone() };
  if (next.canPrompt === snapshot.canPrompt && next.installed === snapshot.installed) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    // Keep Chrome's own mini-infobar from appearing; the app offers install itself.
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    refresh();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installedThisVisit = true;
    refresh();
  });
  if (typeof window.matchMedia === 'function') {
    const standaloneQuery = window.matchMedia('(display-mode: standalone)');
    // Safari < 14 only has the deprecated addListener.
    if (typeof standaloneQuery?.addEventListener === 'function') standaloneQuery.addEventListener('change', refresh);
  }
  snapshot = { canPrompt: false, installed: isStandalone() };
}

export function detectInstallPlatform(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  maxTouchPoints: number = typeof navigator === 'undefined' ? 0 : navigator.maxTouchPoints || 0,
): InstallPlatform {
  // iPadOS reports itself as a Mac; touch points tell them apart. Every iOS
  // browser is WebKit with the same install route, so this check comes first.
  if (/iPad|iPhone|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(userAgent)) return 'android';
  if (/Firefox\//.test(userAgent)) return 'firefox';
  if (/(Chrome|Chromium|Edg|OPR)\//.test(userAgent)) return 'desktop-chromium';
  if (/Safari\//.test(userAgent) && /Macintosh/.test(userAgent)) return 'desktop-safari';
  return 'other';
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Snapshot {
  return snapshot;
}

const serverSnapshot: Snapshot = { canPrompt: false, installed: false };

async function promptInstall(): Promise<InstallOutcome> {
  const event = deferredPrompt;
  if (!event) return 'unavailable';
  // The event can be used once; a second prompt() on it throws.
  deferredPrompt = null;
  refresh();
  try {
    await event.prompt();
    const choice = await event.userChoice;
    if (choice.outcome === 'accepted') {
      installedThisVisit = true;
      refresh();
      return 'accepted';
    }
    return 'dismissed';
  } catch {
    return 'unavailable';
  }
}

/**
 * Install-as-app state for the PWA.
 *
 * `canPrompt` is only ever true in Chromium browsers (Chrome, Edge, Android).
 * Safari and Firefox never fire the event: use `platform` to show the manual
 * steps there, and hide install UI altogether when `installed` is true.
 */
export function useInstallPrompt(): InstallPrompt {
  const state = useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot);
  const prompt = useCallback(() => promptInstall(), []);
  return { canPrompt: state.canPrompt, installed: state.installed, platform: detectInstallPlatform(), prompt };
}

/** Test hook: forget the captured event and the installed flag. Not for app code. */
export function resetInstallPromptForTests(): void {
  deferredPrompt = null;
  installedThisVisit = false;
  snapshot = { canPrompt: false, installed: isStandalone() };
  listeners.forEach((listener) => listener());
}
