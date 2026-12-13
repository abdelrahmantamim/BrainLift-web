/**
 * How /api/sync is wired into server.js. Two properties are easy to lose in
 * an unrelated edit and neither would fail loudly: study text must reach the
 * sync router before the HTML-stripping sanitizer rewrites the body, and the
 * route must sit behind the same checks as the flashcard routes.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server.js'), 'utf8');
const lineOf = (pattern) => source.split('\n').findIndex((line) => pattern.test(line));
const chainOf = (mount) => {
  const line = source.split('\n').find((text) => text.startsWith(`app.use('${mount}', requireAuth`));
  return line.slice(line.indexOf(',') + 1).split(',').map((part) => part.trim()).slice(0, -1);
};

describe('/api/sync in server.js', () => {
  it('keeps the parsed body before the global sanitizer replaces it', () => {
    const keep = lineOf(/^app\.use\('\/api\/sync', \(req, res, next\) => \{ req\.syncBody = req\.body; next\(\); \}\);/);
    const sanitize = lineOf(/^app\.use\(sanitizeInput\);/);
    const parse = lineOf(/^app\.use\(express\.json\(/);
    expect(keep).toBeGreaterThan(parse);
    expect(sanitize).toBeGreaterThan(keep);
  });

  it('is mounted behind the same middleware as /api/flashcards, except the AI-generation limiter', () => {
    const flashcards = chainOf('/api/flashcards').filter((name) => name !== 'generationLimiter');
    expect(flashcards.length).toBeGreaterThanOrEqual(2);
    expect(chainOf('/api/sync')).toEqual(flashcards);
    expect(lineOf(/^app\.use\('\/api\/sync', requireAuth/)).toBeGreaterThan(lineOf(/^app\.use\(dbOutageGuard\);/));
  });
});
