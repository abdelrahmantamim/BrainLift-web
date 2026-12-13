import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF = fileURLToPath(import.meta.url);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|jsx|css|html)$/.test(entry) ? [path] : [];
  });
}

/**
 * The old fallback toast. A message has to say what went wrong ("Couldn't
 * reach BrainLift…", the server's own sentence, …); this one never did, and it
 * used to appear for requests nobody had asked for.
 */
const GENERIC = /an error occurred/i;

describe('error wording', () => {
  it('never uses the generic "An error occurred" anywhere in web/src', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => file !== SELF)
      // Tests may mention the phrase to assert that it is absent.
      .filter((file) => !/\.test\.(ts|tsx)$/.test(file))
      .filter((file) => GENERIC.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file).replace(/\\/g, '/'));

    expect(offenders).toEqual([]);
  });
});
