import toast from 'react-hot-toast';
import { FONT_FILE_HOST, FONT_STYLESHEET_HOST } from './routing';
import { UpdateToast } from './UpdateToast';

/**
 * Registers the service worker (once, from main.tsx) and runs the update flow.
 *
 * A new build never takes over a running page by itself: it installs, waits,
 * and the student gets a small "Update available" toast. Only pressing Reload
 * (or closing every tab) switches builds, so a quiz in progress is never
 * reloaded underneath them.
 */

const UPDATE_TOAST_ID = 'pwa-update';
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const UPDATE_CHECK_MIN_GAP_MS = 15 * 60 * 1000;
/** If the new worker has not taken control this long after Reload was pressed, reload anyway. */
const RELOAD_FALLBACK_MS = 4000;

let started = false;
let reloadRequested = false;

interface PwaEnv {
  DEV: boolean;
  /** Set VITE_PWA_DEV=true to run the worker under `vite dev` (off by default so caching never confuses development). */
  VITE_PWA_DEV?: string;
}

function reloadPage(): void {
  window.location.reload();
}

async function applyUpdate(registration: ServiceWorkerRegistration): Promise<void> {
  toast.dismiss(UPDATE_TOAST_ID);
  const waiting = registration.waiting;
  if (!waiting) {
    // Another tab already switched builds; this page just needs the new files.
    reloadPage();
    return;
  }
  reloadRequested = true;
  waiting.postMessage({ type: 'SKIP_WAITING' });
  window.setTimeout(reloadPage, RELOAD_FALLBACK_MS);
}

function announceUpdate(registration: ServiceWorkerRegistration): void {
  toast(
    () => (
      <UpdateToast onReload={() => void applyUpdate(registration)} onLater={() => toast.dismiss(UPDATE_TOAST_ID)} />
    ),
    { id: UPDATE_TOAST_ID, duration: Infinity, position: 'bottom-center' },
  );
}

function watchForUpdates(registration: ServiceWorkerRegistration): void {
  const container = navigator.serviceWorker;

  // A waiting worker next to an active one is an update. On the very first
  // install there is no controller yet, and nothing to announce.
  const check = () => {
    if (registration.waiting && container.controller) announceUpdate(registration);
  };

  const track = (worker: ServiceWorker | null) => {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') check();
    });
  };

  check();
  track(registration.installing);
  registration.addEventListener('updatefound', () => track(registration.installing));

  container.addEventListener('controllerchange', () => {
    if (reloadRequested) reloadPage();
  });

  let lastCheck = Date.now();
  const lookForUpdate = () => {
    lastCheck = Date.now();
    // Rejects while offline; the next tick tries again.
    registration.update().catch(() => undefined);
  };
  window.setInterval(lookForUpdate, UPDATE_CHECK_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > UPDATE_CHECK_MIN_GAP_MS) lookForUpdate();
  });
}

/**
 * On a first visit the fonts were downloaded before any worker existed, so
 * the worker never saw them. Hand it their URLs once it is active; they come
 * straight from the HTTP cache and are then available offline.
 */
async function keepLoadedFonts(): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const urls = performance
    .getEntriesByType('resource')
    .map((entry) => entry.name)
    .filter((name) => {
      try {
        const host = new URL(name).hostname;
        return host === FONT_STYLESHEET_HOST || host === FONT_FILE_HOST;
      } catch {
        return false;
      }
    });
  if (urls.length > 0) registration.active?.postMessage({ type: 'KEEP_FONTS', urls: Array.from(new Set(urls)) });
}

async function unregisterAll(): Promise<void> {
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((registration) => registration.unregister()));
}

export async function registerServiceWorker(env: PwaEnv = import.meta.env as unknown as PwaEnv): Promise<ServiceWorkerRegistration | null> {
  if (started || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  started = true;

  const devWorker = env.DEV && env.VITE_PWA_DEV === 'true';
  if (env.DEV && !devWorker) {
    // A worker left behind by an earlier build or preview on this port would
    // keep answering with cached files and hide every code change.
    await unregisterAll().catch(() => undefined);
    return null;
  }

  try {
    // vite-plugin-pwa serves the worker unbundled (as a module) under `vite dev`.
    const registration = devWorker
      ? await navigator.serviceWorker.register('/dev-sw.js?dev-sw', { scope: '/', type: 'module', updateViaCache: 'none' })
      : await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    watchForUpdates(registration);
    if (document.readyState === 'complete') void keepLoadedFonts().catch(() => undefined);
    else window.addEventListener('load', () => void keepLoadedFonts().catch(() => undefined), { once: true });
    return registration;
  } catch (error) {
    // The app works without it (online); never let registration break startup.
    console.warn('Service worker registration failed:', error);
    return null;
  }
}

/** Test hook. */
export function resetServiceWorkerRegistrationForTests(): void {
  started = false;
  reloadRequested = false;
}
