import { INTENDED_PATH_KEY } from '@/config/constants';

/** Where a signed-in visitor lands when no other page was asked for. */
export const DEFAULT_SIGNED_IN_PATH = '/dashboard';

/**
 * Returns `value` when it is a path inside this app that is safe to send the
 * browser to after sign-in, otherwise null. Rejects absolute URLs,
 * protocol-relative `//host` (and the `/\host` spelling browsers treat the
 * same way), control characters, and the auth pages themselves (returning to
 * the sign-in page after signing in would loop).
 */
export function sanitizeNextPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    if (url.pathname === '/auth' || url.pathname.startsWith('/auth/')) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** Remembers the page a signed-out visitor asked for (survives the OAuth round trip). */
export function rememberIntendedPath(path: unknown): void {
  const safe = sanitizeNextPath(path);
  if (!safe) return;
  try {
    sessionStorage.setItem(INTENDED_PATH_KEY, safe);
  } catch {
    /* noop */
  }
}

export function peekIntendedPath(): string | null {
  try {
    return sanitizeNextPath(sessionStorage.getItem(INTENDED_PATH_KEY));
  } catch {
    return null;
  }
}

export function clearIntendedPath(): void {
  try {
    sessionStorage.removeItem(INTENDED_PATH_KEY);
  } catch {
    /* noop */
  }
}

/**
 * The page to open after sign-in: the first safe candidate, else the
 * remembered page, else the dashboard.
 */
export function resolveNextPath(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const safe = sanitizeNextPath(candidate);
    if (safe) return safe;
  }
  return peekIntendedPath() ?? DEFAULT_SIGNED_IN_PATH;
}

type NavigateFn = (to: string, options?: { replace?: boolean; state?: unknown }) => void;

let appNavigator: NavigateFn | null = null;

/** Lets code outside the React tree navigate with the router (set by AuthBootstrap). */
export function setAppNavigator(navigate: NavigateFn | null): void {
  appNavigator = navigate;
}

/** Leaving the app for another origin (the OAuth provider). An object so tests can observe it. */
export const externalNavigation = {
  go(url: string): void {
    window.location.assign(url);
  },
};

/** In-app navigation from outside React; falls back to a page load before the router exists. */
export function navigateTo(path: string, options?: { replace?: boolean; state?: unknown }): void {
  if (appNavigator) {
    appNavigator(path, options);
  } else if (window.location.pathname !== path) {
    externalNavigation.go(path);
  }
}
