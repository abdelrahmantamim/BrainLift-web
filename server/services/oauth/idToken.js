/**
 * Verification of an OpenID Connect id_token, shared by every provider and
 * every entry point (web redirect flow, mobile token endpoints, stand-in).
 *
 * A token is accepted only if ALL of these hold:
 *   - it is signed (RS256) by a key from the provider's key set;
 *   - `iss` is one of the provider's issuers;
 *   - `aud` is one of OUR client ids for that provider;
 *   - it has not expired (`exp` is mandatory) and was not issued in the future;
 *   - when a nonce is expected, the token carries that nonce;
 *   - it names a subject.
 * `email_verified` is reported, and enforced where accounts are resolved.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { OAuthError, OAuthUnavailableError } from './errors.js';

const CLOCK_TOLERANCE_SECONDS = 60;
const MAX_TOKEN_LENGTH = 8192;

function invalid(reason) {
  return new OAuthError('invalid_token', `The sign-in token was not accepted (${reason}).`, 401);
}

function timingSafeEqualStrings(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function nonceMatches(claim, expected, allowHashed) {
  if (typeof claim !== 'string' || claim.length === 0) return false;
  if (timingSafeEqualStrings(claim, expected)) return true;
  // Native Apple sign-in sends the provider a SHA-256 of the app's nonce.
  return allowHashed && timingSafeEqualStrings(claim, crypto.createHash('sha256').update(expected).digest('hex'));
}

/**
 * @param {string} token
 * @param {object} options
 * @param {string} options.provider                 'google' | 'apple' (reported back)
 * @param {string[]} options.issuers
 * @param {string[]} options.audiences
 * @param {{ getKey: (kid: string) => Promise<import('node:crypto').KeyObject | null> }} options.keySet
 * @param {string} [options.nonce]                  the nonce this server (or app) generated
 * @param {boolean} [options.requireNonce]          refuse when no nonce was supplied to compare (web flow)
 * @param {boolean} [options.allowHashedNonce]      also accept sha256(nonce) in the token (mobile)
 * @returns {Promise<{ provider: string, sub: string, email: string | null, emailVerified: boolean, name: string | null, picture: string | null }>}
 */
export async function verifyIdToken(token, {
  provider,
  issuers,
  audiences,
  keySet,
  nonce,
  requireNonce = false,
  allowHashedNonce = false,
}) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw invalid('malformed');
  if (!Array.isArray(audiences) || audiences.length === 0 || !Array.isArray(issuers) || issuers.length === 0) {
    throw new OAuthError('provider_not_configured', 'This sign-in method is not configured.', 503);
  }

  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || typeof decoded.payload !== 'object' || decoded.payload === null) throw invalid('malformed');
  if (decoded.header.alg !== 'RS256') throw invalid('unsupported algorithm');
  if (typeof decoded.header.kid !== 'string' || decoded.header.kid.length === 0) throw invalid('no key id');

  // Throws OAuthUnavailableError when the provider's keys cannot be obtained.
  const key = await keySet.getKey(decoded.header.kid);
  if (!key) throw invalid('unknown signing key');

  let claims;
  try {
    claims = jwt.verify(token, key, {
      algorithms: ['RS256'],
      issuer: issuers,
      audience: audiences,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
  } catch (error) {
    if (error instanceof OAuthUnavailableError) throw error;
    if (error?.name === 'TokenExpiredError') throw invalid('expired');
    const message = String(error?.message || '');
    if (message.includes('audience')) throw invalid('wrong audience');
    if (message.includes('issuer')) throw invalid('wrong issuer');
    throw invalid('bad signature');
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number') throw invalid('no expiry');
  if (typeof claims.iat === 'number' && claims.iat > now + CLOCK_TOLERANCE_SECONDS) throw invalid('issued in the future');
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) throw invalid('no subject');

  if (nonce !== undefined && nonce !== null) {
    if (!nonceMatches(claims.nonce, nonce, allowHashedNonce)) throw invalid('nonce mismatch');
  } else if (requireNonce) {
    throw invalid('nonce missing');
  }

  const email = typeof claims.email === 'string' && claims.email.includes('@') ? claims.email.trim().toLowerCase() : null;
  return {
    provider,
    sub: claims.sub,
    email,
    // Apple sends the string "true".
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 100) : null,
    picture: typeof claims.picture === 'string' && /^https:\/\//.test(claims.picture) ? claims.picture : null,
  };
}
