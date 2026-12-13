/**
 * The browser behind the engine: clock, timers, connectivity and visibility
 * events, Web Locks, BroadcastChannel — plus this browser profile's device
 * identity.
 */
import type { SyncChannel, SyncPlatform } from './types';

const DEVICE_ID_KEY = 'brainlift:device-id';

export function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // `randomUUID` needs a secure context; a dev server reached over plain http does not have one.
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let memoryDeviceId: string | null = null;

/**
 * One id per browser profile, shared by every account that signs in here:
 * it names the device, not the student.
 */
export function getDeviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_ID_KEY);
    if (stored) return stored;
    const created = randomUuid();
    localStorage.setItem(DEVICE_ID_KEY, created);
    return created;
  } catch {
    // Storage blocked: stable for this page at least.
    memoryDeviceId ??= randomUuid();
    return memoryDeviceId;
  }
}

/** "Chrome on Windows" — what other devices show next to this device's copy in a conflict. */
export function describeDevice(userAgent: string): string {
  const ua = userAgent || '';
  let browser = 'Browser';
  if (/Edg(e|A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  let system = '';
  if (/iPhone|iPod/.test(ua)) system = 'iPhone';
  else if (/iPad/.test(ua)) system = 'iPad';
  else if (/Android/.test(ua)) system = 'Android';
  else if (/Windows/.test(ua)) system = 'Windows';
  else if (/CrOS/.test(ua)) system = 'ChromeOS';
  else if (/Mac OS X|Macintosh/.test(ua)) system = 'Mac';
  else if (/Linux/.test(ua)) system = 'Linux';

  return system ? `${browser} on ${system}` : browser;
}

function listen(target: EventTarget | undefined, type: string, handler: () => void): () => void {
  if (!target) return () => {};
  target.addEventListener(type, handler);
  return () => target.removeEventListener(type, handler);
}

export function createBrowserPlatform(): SyncPlatform {
  const win = typeof window !== 'undefined' ? window : undefined;
  const doc = typeof document !== 'undefined' ? document : undefined;
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;

  const platform: SyncPlatform = {
    now: () => Date.now(),
    uuid: randomUuid,
    random: () => Math.random(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    isOnline: () => (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine),
    onOnline: (listener) => listen(win, 'online', listener),
    onOffline: (listener) => listen(win, 'offline', listener),
    onVisible: (listener) =>
      listen(doc, 'visibilitychange', () => {
        if (doc?.visibilityState === 'visible') listener();
      }),
    onHidden: (listener) => {
      const offVisibility = listen(doc, 'visibilitychange', () => {
        if (doc?.visibilityState === 'hidden') listener();
      });
      const offPageHide = listen(win, 'pagehide', listener);
      return () => {
        offVisibility();
        offPageHide();
      };
    },
    openChannel: (name) => {
      if (typeof BroadcastChannel === 'undefined') return null;
      let channel: BroadcastChannel;
      try {
        channel = new BroadcastChannel(name);
      } catch {
        return null;
      }
      const wrapped: SyncChannel = {
        post: (message) => {
          try {
            channel.postMessage(message);
          } catch {
            /* closed, or the message could not be cloned: other tabs catch up on their next read */
          }
        },
        onMessage: (listener) => {
          channel.onmessage = (event) => listener(event.data);
        },
        close: () => channel.close(),
      };
      return wrapped;
    },
  };
  if (locks && typeof locks.request === 'function') {
    platform.lock = <T,>(name: string, fn: () => Promise<T>) => locks.request(name, fn) as Promise<T>;
  }
  return platform;
}
