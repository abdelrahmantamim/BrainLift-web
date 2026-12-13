import { LEGACY_SHARED_KEYS, USER_KEY, USER_STORAGE_PREFIX } from '@/config/constants';

/**
 * localStorage values that belong to one account are stored under a key that
 * contains the account's id, so a second student on the same browser can
 * never read the first student's values even if a cleanup is missed.
 *
 * These keys are removed when that user signs out. Anything that must survive
 * a sign-out (unsent work, drafts) belongs in the `@/sync` stores instead.
 */

/** Id of the user currently signed in on this browser, or null. */
export function currentUserId(): string | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const id = (JSON.parse(raw) as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function userKey(userId: string, name: string): string {
  return `${USER_STORAGE_PREFIX}${userId}:${name}`;
}

/** Reads a value of the signed-in user (or of `userId`). Null when signed out. */
export function getUserItem(name: string, userId: string | null = currentUserId()): string | null {
  if (!userId) return null;
  try {
    return localStorage.getItem(userKey(userId, name));
  } catch {
    return null;
  }
}

/** Stores a value for the signed-in user (or `userId`). Does nothing when signed out. */
export function setUserItem(name: string, value: string, userId: string | null = currentUserId()): void {
  if (!userId) return;
  try {
    localStorage.setItem(userKey(userId, name), value);
  } catch {
    /* storage full or unavailable: the value is only a cache */
  }
}

export function removeUserItem(name: string, userId: string | null = currentUserId()): void {
  if (!userId) return;
  try {
    localStorage.removeItem(userKey(userId, name));
  } catch {
    /* noop */
  }
}

/** Removes every localStorage value stored for `userId`. */
export function clearUserStorage(userId: string): void {
  const prefix = userKey(userId, '');
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) doomed.push(key);
    }
    doomed.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* noop */
  }
}

/** Removes the keys older builds shared between accounts. */
export function clearLegacySharedKeys(): void {
  try {
    LEGACY_SHARED_KEYS.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* noop */
  }
}
