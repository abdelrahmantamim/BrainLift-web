import { readStackState, stopStack } from './stack.mjs';

/**
 * Safety net. The function returned by global setup is what normally stops
 * the stack; this only acts if a stack started by THIS run is still recorded
 * afterwards, and never touches one that was started by hand.
 */
export default async function globalTeardown(): Promise<void> {
  const state = readStackState();
  if (state && state.mode === 'playwright' && state.owner?.pid === process.pid) {
    await stopStack();
  }
}
