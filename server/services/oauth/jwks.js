/**
 * A provider's signing keys (JWKS), cached.
 *
 * Keys are fetched with a bounded-time request and kept for `maxAgeMs`. A key
 * id that is not in a fresh cache triggers one refetch (providers rotate
 * keys), rate-limited so forged tokens with random key ids cannot make this
 * server hammer the provider. When the key set cannot be fetched and no
 * trustworthy cached copy covers the token, verification stops with
 * OAuthUnavailableError — an outage never turns into an accepted token.
 */
import crypto from 'node:crypto';
import { OAuthUnavailableError } from './errors.js';
import { fetchJson } from './http.js';

const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
// Keys already fetched from the provider stay usable this long if it is unreachable.
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
const MIN_REFETCH_INTERVAL_MS = 30 * 1000;

function importKeys(jwks) {
  const keys = new Map();
  for (const jwk of Array.isArray(jwks?.keys) ? jwks.keys : []) {
    if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    if (jwk.use && jwk.use !== 'sig') continue;
    try {
      keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    } catch {
      // An unusable entry is skipped; a token signed with it will simply not verify.
    }
  }
  return keys;
}

/**
 * @param {object} options
 * @param {string} options.uri
 * @param {number} [options.maxAgeMs]
 * @returns {{ getKey: (kid: string) => Promise<import('node:crypto').KeyObject | null>, clear: () => void }}
 */
export function createRemoteKeySet({ uri, maxAgeMs = DEFAULT_MAX_AGE_MS }) {
  let keys = new Map();
  let fetchedAt = 0;
  let lastAttemptAt = 0;
  let inflight = null;

  const refresh = () => {
    if (!inflight) {
      lastAttemptAt = Date.now();
      inflight = (async () => {
        const { ok, body } = await fetchJson(uri, { headers: { accept: 'application/json' } });
        const imported = ok ? importKeys(body) : new Map();
        if (imported.size === 0) {
          throw new OAuthUnavailableError(undefined, { cause: new Error(`no usable signing keys at ${uri}`) });
        }
        keys = imported;
        fetchedAt = Date.now();
      })().finally(() => { inflight = null; });
    }
    return inflight;
  };

  return {
    async getKey(kid) {
      const age = Date.now() - fetchedAt;
      const fresh = fetchedAt > 0 && age < maxAgeMs;
      if (fresh && keys.has(kid)) return keys.get(kid);
      // Fresh cache without this key id: refetch (rotation), but not for every forged token.
      if (fresh && Date.now() - lastAttemptAt < MIN_REFETCH_INTERVAL_MS) return null;

      try {
        await refresh();
      } catch (error) {
        if (fetchedAt > 0 && age < MAX_STALE_MS && keys.has(kid)) return keys.get(kid);
        throw error;
      }
      return keys.get(kid) ?? null;
    },
    clear() {
      keys = new Map();
      fetchedAt = 0;
      lastAttemptAt = 0;
    },
  };
}

/** A fixed, in-process key set (the local stand-in provider). */
export function createLocalKeySet(entries) {
  const keys = new Map(entries);
  return {
    async getKey(kid) {
      return keys.get(kid) ?? null;
    },
    clear() {},
  };
}
