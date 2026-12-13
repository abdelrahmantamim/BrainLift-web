import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { Toaster } from 'react-hot-toast';
import toast from 'react-hot-toast';
import { registerServiceWorker, resetServiceWorkerRegistrationForTests } from './register';

type Listener = (event?: unknown) => void;

class FakeTarget {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string) {
    this.listeners.get(type)?.forEach((listener) => listener({ type }));
  }
}

class FakeWorker extends FakeTarget {
  state = 'installing';
  postMessage = vi.fn();
  setState(state: string) {
    this.state = state;
    this.emit('statechange');
  }
}

class FakeRegistration extends FakeTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
  update = vi.fn(() => Promise.resolve());
  unregister = vi.fn(() => Promise.resolve(true));
}

class FakeContainer extends FakeTarget {
  controller: FakeWorker | null = null;
  registration = new FakeRegistration();
  register = vi.fn(() => Promise.resolve(this.registration));
  getRegistrations = vi.fn(() => Promise.resolve([this.registration]));
  ready = new Promise<FakeRegistration>(() => {});
}

const PROD = { DEV: false };
let container: FakeContainer;
let reload: ReturnType<typeof vi.fn>;
const originalLocation = window.location;

function installFakeServiceWorker() {
  container = new FakeContainer();
  Object.defineProperty(window.navigator, 'serviceWorker', { value: container, configurable: true });
}

/** Registration can raise the update toast, which is a React state change. */
async function register(env: { DEV: boolean; VITE_PWA_DEV?: string }) {
  let result: ServiceWorkerRegistration | null = null;
  await act(async () => {
    result = await registerServiceWorker(env);
  });
  return result;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  resetServiceWorkerRegistrationForTests();
  installFakeServiceWorker();
  reload = vi.fn();
  Object.defineProperty(window, 'location', { value: { ...originalLocation, reload }, configurable: true, writable: true });
  toast.remove();
});

afterEach(() => {
  // Unmount the Toaster before clearing its store.
  cleanup();
  Object.defineProperty(window, 'location', { value: originalLocation, configurable: true, writable: true });
  delete (window.navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
  vi.useRealTimers();
  toast.remove();
});

describe('registerServiceWorker', () => {
  it('registers /sw.js once, for the whole site, bypassing the HTTP cache', async () => {
    await register(PROD);
    await register(PROD);
    expect(container.register).toHaveBeenCalledTimes(1);
    expect(container.register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' });
  });

  it('does not register under vite dev, and removes a worker left by an earlier preview', async () => {
    const result = await registerServiceWorker({ DEV: true });
    expect(result).toBeNull();
    expect(container.register).not.toHaveBeenCalled();
    expect(container.registration.unregister).toHaveBeenCalledTimes(1);
  });

  it('registers the dev worker when explicitly enabled', async () => {
    await registerServiceWorker({ DEV: true, VITE_PWA_DEV: 'true' });
    expect(container.register).toHaveBeenCalledWith('/dev-sw.js?dev-sw', { scope: '/', type: 'module', updateViaCache: 'none' });
    expect(container.registration.unregister).not.toHaveBeenCalled();
  });

  it('does nothing where service workers do not exist', async () => {
    delete (window.navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    await expect(registerServiceWorker(PROD)).resolves.toBeNull();
  });

  it('survives a failed registration', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    container.register.mockRejectedValueOnce(new Error('insecure'));
    await expect(registerServiceWorker(PROD)).resolves.toBeNull();
    warn.mockRestore();
  });

  it('stays quiet on the first install: there is nothing to update from', async () => {
    render(<Toaster />);
    const worker = new FakeWorker();
    container.registration.installing = worker;
    await register(PROD);

    container.registration.waiting = worker;
    act(() => worker.setState('installed'));
    await flush();
    expect(screen.queryByTestId('pwa-update-toast')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('shows "Update available" when a new build is waiting, and reloads only when asked', async () => {
    render(<Toaster />);
    container.controller = new FakeWorker();
    await register(PROD);

    const next = new FakeWorker();
    container.registration.installing = next;
    act(() => container.registration.emit('updatefound'));
    container.registration.installing = null;
    container.registration.waiting = next;
    act(() => next.setState('installed'));
    await flush();

    expect(screen.getByTestId('pwa-update-toast')).toHaveTextContent('Update available');
    // No surprise reload, and the waiting worker has not been told to take over.
    expect(reload).not.toHaveBeenCalled();
    expect(next.postMessage).not.toHaveBeenCalled();

    // The new worker taking control for any other reason does not reload either.
    act(() => container.emit('controllerchange'));
    expect(reload).not.toHaveBeenCalled();

    await act(async () => {
      screen.getByTestId('pwa-update-reload').click();
    });
    expect(next.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reload).not.toHaveBeenCalled();

    act(() => container.emit('controllerchange'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('announces a build that was already waiting when the page opened', async () => {
    render(<Toaster />);
    container.controller = new FakeWorker();
    container.registration.waiting = new FakeWorker();
    await register(PROD);
    await flush();
    expect(screen.getByTestId('pwa-update-toast')).toBeInTheDocument();
  });

  it('"Later" dismisses the toast without switching builds', async () => {
    render(<Toaster />);
    container.controller = new FakeWorker();
    const waiting = new FakeWorker();
    container.registration.waiting = waiting;
    await register(PROD);
    await flush();

    await act(async () => {
      screen.getByTestId('pwa-update-later').click();
    });
    expect(waiting.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('just reloads when another tab already switched builds', async () => {
    render(<Toaster />);
    container.controller = new FakeWorker();
    container.registration.waiting = new FakeWorker();
    await register(PROD);
    await flush();

    // Another tab pressed Reload first: nothing is waiting any more.
    container.registration.waiting = null;
    await act(async () => {
      screen.getByTestId('pwa-update-reload').click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('looks for a new build every hour', async () => {
    vi.useFakeTimers();
    await register(PROD);
    expect(container.registration.update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(container.registration.update).toHaveBeenCalledTimes(1);
  });

  it('a failed update check (offline) is not an error', async () => {
    vi.useFakeTimers();
    container.registration.update.mockRejectedValue(new Error('offline'));
    await register(PROD);
    await expect(vi.advanceTimersByTimeAsync(60 * 60 * 1000)).resolves.not.toThrow();
  });
});
