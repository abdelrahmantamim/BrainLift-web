/**
 * Registry of "forget the signed-in user" callbacks.
 *
 * Every store or module-level cache that holds data belonging to the signed-in
 * user registers a function that puts it back to its empty state:
 *
 *   registerResettable(() => useMyStore.setState(initialState));
 *
 * `authStore.logout()` (the only sign-out path) calls them all, so the next
 * student to sign in on this browser starts with nothing in memory.
 */
type Reset = () => void;

const resets = new Set<Reset>();

/** Registers a reset callback. Returns a function that removes it again. */
export function registerResettable(reset: Reset): () => void {
  resets.add(reset);
  return () => {
    resets.delete(reset);
  };
}

/** Runs every registered reset. One failing reset never stops the others. */
export function resetAllStores(): void {
  resets.forEach((reset) => {
    try {
      reset();
    } catch (error) {
      console.error('A store failed to reset on sign-out:', error);
    }
  });
}
