/**
 * Password hashing for every credential in the database.
 *
 * New hashes are always Better Auth's native format (`<salt>:<key>`, scrypt
 * N=16384 r=16 p=1, 64-byte key). Verification additionally understands the
 * two formats that older code paths left behind, so nobody is locked out:
 *
 *   - `s2:<salt>:<key>` — written by the former hand-rolled change-password
 *     endpoint: scrypt N=16384 r=8 p=1, 64-byte key, the salt used as the
 *     literal hex string, no Unicode normalisation.
 *   - bcrypt (`$2a$…` / `$2b$…`) — administrator accounts migrated from the
 *     old `admin_users` table.
 *
 * Until this change every request body went through the HTML sanitiser before
 * it reached the hashing code, so for a password containing `<` the stored
 * hash is the hash of the *sanitised* text. Verification therefore tries the
 * password as typed and, failing that, its legacy-sanitised form. A match by
 * any legacy route reports `needsRehash`, and the caller stores a native hash
 * of the password as typed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { hashPassword as nativeHash, verifyPassword as nativeVerify } from 'better-auth/crypto';

const NATIVE_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{128}$/i;
const LEGACY_S2_PATTERN = /^s2:[^:]+:[0-9a-f]{128}$/i;
const BCRYPT_PATTERN = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/;

const LEGACY_S2_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const LEGACY_S2_KEY_LENGTH = 64;

/** Lets a caller of Better Auth's sign-in learn how the password matched. */
const checkContext = new AsyncLocalStorage();

/** 'native' | 'legacy-s2' | 'bcrypt' | 'unknown' */
export function identifyHashFormat(hash) {
  if (typeof hash !== 'string' || hash.length === 0) return 'unknown';
  if (BCRYPT_PATTERN.test(hash)) return 'bcrypt';
  if (LEGACY_S2_PATTERN.test(hash)) return 'legacy-s2';
  if (NATIVE_PATTERN.test(hash)) return 'native';
  return 'unknown';
}

// scrypt runs on Node's small shared worker pool, which new database
// connections, DNS lookups and file reads also need. A burst of sign-ins (a
// class logging in together) would otherwise fill it for seconds and make
// unrelated requests time out, so only part of the pool is ever used for
// hashing; further hashes wait their turn.
const MAX_CONCURRENT_HASHES = Math.max(1, Math.floor((Number(process.env.UV_THREADPOOL_SIZE) || 4) / 2));
let hashing = 0;
const waiting = [];

async function withHashSlot(fn) {
  if (hashing >= MAX_CONCURRENT_HASHES) {
    // The finishing job hands its slot straight to the next in line.
    await new Promise((resolve) => waiting.push(resolve));
  } else {
    hashing += 1;
  }
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing -= 1;
  }
}

/** Hash a password in the native format. */
export function hashPassword(password) {
  return withHashSlot(() => nativeHash(password));
}

function scryptAsync(password, salt, keyLength, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLength, params, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

function equalHex(expectedHex, actualBuffer) {
  const expected = Buffer.from(expectedHex, 'hex');
  return expected.length === actualBuffer.length && crypto.timingSafeEqual(expected, actualBuffer);
}

async function matches(format, hash, candidate) {
  try {
    if (format === 'native') return await withHashSlot(() => nativeVerify({ hash, password: candidate }));
    if (format === 'bcrypt') return await bcrypt.compare(candidate, hash);
    if (format === 'legacy-s2') {
      const [, salt, key] = hash.split(':');
      const derived = await withHashSlot(() => scryptAsync(candidate, salt, LEGACY_S2_KEY_LENGTH, LEGACY_S2_PARAMS));
      return equalHex(key, derived);
    }
    return false;
  } catch {
    // A malformed stored value is a non-match, not a server error.
    return false;
  }
}

/**
 * The text the old global sanitiser would have turned this password into, or
 * null when it would have left it alone. The sanitiser only ever rewrote
 * strings containing `<`, so everything else skips loading it.
 */
async function legacySanitisedForm(password) {
  if (!password.includes('<')) return null;
  const { sanitizeText } = await import('../middleware/xssProtection.middleware.js');
  const sanitised = sanitizeText(password);
  return sanitised === password ? null : sanitised;
}

/**
 * Compare a typed password with a stored hash of any supported format.
 * @returns {Promise<{ ok: boolean, format: string, viaSanitised: boolean, needsRehash: boolean }>}
 */
export async function checkPassword(hash, password) {
  const format = identifyHashFormat(hash);
  const miss = { ok: false, format, viaSanitised: false, needsRehash: false };
  if (format === 'unknown' || typeof password !== 'string') return miss;

  if (await matches(format, hash, password)) {
    return { ok: true, format, viaSanitised: false, needsRehash: format !== 'native' };
  }
  const sanitised = await legacySanitisedForm(password);
  if (sanitised !== null && sanitised.length > 0 && (await matches(format, hash, sanitised))) {
    return { ok: true, format, viaSanitised: true, needsRehash: true };
  }
  return miss;
}

/** Better Auth `emailAndPassword.password.verify` hook. */
export async function verifyPassword({ hash, password }) {
  const result = await checkPassword(hash, password);
  const store = checkContext.getStore();
  if (store) store.result = result;
  return result.ok;
}

/**
 * Run `fn` (a Better Auth call that verifies a password) and report how the
 * password matched, so the caller can upgrade a legacy hash afterwards.
 * @returns {Promise<{ value: any, check: { ok: boolean, needsRehash: boolean } | undefined }>}
 */
export async function withPasswordCheck(fn) {
  const store = {};
  const value = await checkContext.run(store, fn);
  return { value, check: store.result };
}
