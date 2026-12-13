import { startStack, stopStack } from './stack.mjs';

/**
 * Starts PostgreSQL, the server and the built web app before the first test
 * (or adopts a stack already started by hand for this port base). Returns the
 * teardown, so exactly what this run started is what this run stops.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack({
    mode: 'playwright',
    log: (line: string) => process.stdout.write(`[e2e] ${line}\n`),
  });
  return async () => {
    await stopStack(stack);
  };
}
