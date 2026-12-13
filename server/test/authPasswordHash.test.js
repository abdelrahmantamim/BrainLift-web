// Every password hash format that exists in the database must keep verifying,
// and anything verified through a legacy route must be flagged for re-hashing.
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { hashPassword as betterAuthHash } from 'better-auth/crypto';
import { sanitizeText } from '../middleware/xssProtection.middleware.js';
import {
  checkPassword, hashPassword, identifyHashFormat, verifyPassword, withPasswordCheck,
} from '../utils/passwordHash.js';

// Exactly what the former hand-rolled change-password endpoint stored.
function legacyS2Hash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `s2:${salt}:${key.toString('hex')}`;
}

describe('identifyHashFormat', () => {
  it('tells the three formats apart', async () => {
    expect(identifyHashFormat(await hashPassword('x'))).toBe('native');
    expect(identifyHashFormat(legacyS2Hash('x'))).toBe('legacy-s2');
    expect(identifyHashFormat(bcrypt.hashSync('x', 4))).toBe('bcrypt');
    expect(identifyHashFormat('$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy')).toBe('bcrypt');
  });

  it.each([undefined, null, '', 'plaintext', 'abc:def', 's2:only-two-parts', 42, '$2b$10$tooshort'])('calls %j unknown', (value) => {
    expect(identifyHashFormat(value)).toBe('unknown');
  });
});

describe('hashPassword', () => {
  it('writes the native format, salted, and interchangeable with Better Auth\'s own', async () => {
    const [first, second] = await Promise.all([hashPassword('correct horse 42'), hashPassword('correct horse 42')]);
    expect(first).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(first).not.toBe(second);

    const theirs = await betterAuthHash('correct horse 42');
    expect(await checkPassword(theirs, 'correct horse 42')).toEqual({ ok: true, format: 'native', viaSanitised: false, needsRehash: false });
  });
});

describe('checkPassword', () => {
  it('native: matches the right password only, and needs no re-hash', async () => {
    const hash = await hashPassword('correct horse 42');
    expect(await checkPassword(hash, 'correct horse 42')).toEqual({ ok: true, format: 'native', viaSanitised: false, needsRehash: false });
    expect((await checkPassword(hash, 'correct horse 43')).ok).toBe(false);
    expect((await checkPassword(hash, '')).ok).toBe(false);
  });

  it('legacy s2: matches the right password only, and asks for a re-hash', async () => {
    const hash = legacyS2Hash('Old pass 7!');
    expect(await checkPassword(hash, 'Old pass 7!')).toEqual({ ok: true, format: 'legacy-s2', viaSanitised: false, needsRehash: true });
    expect(await checkPassword(hash, 'old pass 7!')).toEqual({ ok: false, format: 'legacy-s2', viaSanitised: false, needsRehash: false });
  });

  it('legacy s2 is not what the native verifier computes (the lockout this guards against)', async () => {
    const [, salt, key] = legacyS2Hash('Old pass 7!').split(':');
    // The same salt and key relabelled as a native hash must not verify: the parameters differ.
    expect((await checkPassword(`${salt}:${key}`, 'Old pass 7!')).ok).toBe(false);
  });

  it('bcrypt: matches the right password only, and asks for a re-hash', async () => {
    const hash = bcrypt.hashSync('admin pass 9', 4);
    expect(await checkPassword(hash, 'admin pass 9')).toEqual({ ok: true, format: 'bcrypt', viaSanitised: false, needsRehash: true });
    expect((await checkPassword(hash, 'admin pass 8')).ok).toBe(false);
  });

  it.each([
    ['native', (password) => hashPassword(password)],
    ['legacy-s2', (password) => legacyS2Hash(password)],
    ['bcrypt', (password) => bcrypt.hashSync(password, 4)],
  ])('%s: accepts the typed password when the stored hash is of its old filtered form', async (format, makeHash) => {
    const typed = 'p<b>ass</b>word<3 ok';
    const filtered = sanitizeText(typed);
    expect(filtered).not.toBe(typed);

    const hash = await makeHash(filtered);
    expect(await checkPassword(hash, typed)).toEqual({ ok: true, format, viaSanitised: true, needsRehash: true });
    // A different password whose filtered form differs does not match.
    expect((await checkPassword(hash, 'p<i>ass</i>wurd<3 ok')).ok).toBe(false);
  });

  it('never matches through an empty filtered form', async () => {
    // "<b>" filters to nothing; a hash of the empty string must not make every tag a valid password.
    const hash = await hashPassword('');
    expect(sanitizeText('<b></b>')).toBe('');
    expect((await checkPassword(hash, '<b></b>')).ok).toBe(false);
  });

  it('treats malformed stored values and non-string input as a mismatch, not an error', async () => {
    const hash = await hashPassword('x');
    for (const stored of [null, undefined, '', 'garbage', 's2:zz:nothex', '$2b$10$', `${'0'.repeat(32)}:${'g'.repeat(128)}`]) {
      expect((await checkPassword(stored, 'x')).ok).toBe(false);
    }
    for (const typed of [undefined, null, 42, {}, ['x']]) {
      expect((await checkPassword(hash, typed)).ok).toBe(false);
    }
  });

  it('is exact about what was typed: no trimming, case folding or Unicode surprises', async () => {
    const hash = await hashPassword(' Pässword ');
    expect((await checkPassword(hash, ' Pässword ')).ok).toBe(true);
    expect((await checkPassword(hash, 'Pässword')).ok).toBe(false);
    expect((await checkPassword(hash, ' pässword ')).ok).toBe(false);
  });
});

describe('the Better Auth verify hook', () => {
  it('returns a plain boolean and reports how the password matched to withPasswordCheck', async () => {
    const legacy = legacyS2Hash('Old pass 7!');
    expect(await verifyPassword({ hash: legacy, password: 'Old pass 7!' })).toBe(true);

    const matched = await withPasswordCheck(() => verifyPassword({ hash: legacy, password: 'Old pass 7!' }));
    expect(matched).toEqual({ value: true, check: { ok: true, format: 'legacy-s2', viaSanitised: false, needsRehash: true } });

    const missed = await withPasswordCheck(() => verifyPassword({ hash: legacy, password: 'nope' }));
    expect(missed.value).toBe(false);
    expect(missed.check.needsRehash).toBe(false);

    const untouched = await withPasswordCheck(async () => 'no password was checked');
    expect(untouched).toEqual({ value: 'no password was checked', check: undefined });
  });

  it('keeps concurrent sign-ins apart', async () => {
    const native = await hashPassword('native pass');
    const legacy = legacyS2Hash('legacy pass');
    const results = await Promise.all(Array.from({ length: 12 }, (unused, index) => withPasswordCheck(
      () => (index % 2 ? verifyPassword({ hash: legacy, password: 'legacy pass' }) : verifyPassword({ hash: native, password: 'native pass' })),
    )));
    results.forEach((result, index) => {
      expect(result.value).toBe(true);
      expect(result.check.format).toBe(index % 2 ? 'legacy-s2' : 'native');
    });
  });

  it('gets through a burst far larger than the hashing concurrency limit', async () => {
    const hash = await hashPassword('burst pass');
    const outcomes = await Promise.all(Array.from({ length: 60 }, (unused, index) => checkPassword(hash, index % 3 ? 'burst pass' : 'wrong')));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(40);
  }, 30_000);
});
