/**
 * Google and Apple as identity providers: where their keys are, which of our
 * client ids a token may be addressed to, how the web flow is started and how
 * its response is turned into an id_token. The local stand-in is a third
 * implementation of the same shape.
 */
import { OAuthError } from './errors.js';
import { fetchJson } from './http.js';
import { createRemoteKeySet } from './jwks.js';
import { redeemStandInCode, standInKeySet, STANDIN_AUDIENCE, STANDIN_ISSUER } from './standin.js';

export const PROVIDERS = ['google', 'apple'];

const GOOGLE = {
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  keySet: createRemoteKeySet({ uri: 'https://www.googleapis.com/oauth2/v3/certs' }),
};

const APPLE = {
  issuers: ['https://appleid.apple.com'],
  authorizeUrl: 'https://appleid.apple.com/auth/authorize',
  keySet: createRemoteKeySet({ uri: 'https://appleid.apple.com/auth/keys' }),
};

/** Drop cached provider keys (tests). */
export function resetOAuthKeyCaches() {
  GOOGLE.keySet.clear();
  APPLE.keySet.clear();
}

const configured = (...names) => [...new Set(
  names.map((name) => process.env[name]).filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()),
)];

/** Which providers the web flow can use with the current configuration. */
export function configuredWebProviders() {
  return {
    google: configured('GOOGLE_WEB_CLIENT_ID').length > 0 && configured('GOOGLE_CLIENT_SECRET').length > 0,
    apple: configured('APPLE_WEB_CLIENT_ID').length > 0,
  };
}

/**
 * How to verify a token sent by the mobile apps. The apps obtain tokens for
 * their own client ids (iOS, Android, Expo web) or the app's bundle id.
 */
export function mobileVerifier(provider) {
  if (provider === 'google') {
    return {
      provider,
      issuers: GOOGLE.issuers,
      audiences: configured(
        'GOOGLE_WEB_CLIENT_ID', 'GOOGLE_CLIENT_ID', 'EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID',
        'EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID', 'EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID',
      ),
      keySet: GOOGLE.keySet,
    };
  }
  if (provider === 'apple') {
    return {
      provider,
      issuers: APPLE.issuers,
      audiences: configured('APPLE_CLIENT_ID', 'APPLE_WEB_CLIENT_ID'),
      keySet: APPLE.keySet,
    };
  }
  throw new OAuthError('unknown_provider', 'Unknown sign-in provider.', 404);
}

const query = (params) => new URLSearchParams(
  Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== ''),
).toString();

function googleWeb() {
  const [clientId] = configured('GOOGLE_WEB_CLIENT_ID');
  const [clientSecret] = configured('GOOGLE_CLIENT_SECRET');
  return {
    provider: 'google',
    issuers: GOOGLE.issuers,
    // The web flow only accepts tokens issued to the web client.
    audiences: clientId ? [clientId] : [],
    keySet: GOOGLE.keySet,
    usesPkce: true,
    authorizeUrl: ({ state, nonce, codeChallenge, redirectUri }) => `${GOOGLE.authorizeUrl}?${query({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    })}`,
    async idTokenFromCallback({ code, verifier, redirectUri }) {
      if (typeof code !== 'string' || !code) throw new OAuthError('invalid_grant', 'The sign-in response was incomplete. Please try again.', 401);
      const { ok, body } = await fetchJson(GOOGLE.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: query({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      if (!ok || typeof body?.id_token !== 'string') {
        throw new OAuthError('invalid_grant', 'The sign-in response was not accepted. Please try again.', 401);
      }
      return body.id_token;
    },
  };
}

function appleWeb() {
  const [clientId] = configured('APPLE_WEB_CLIENT_ID');
  return {
    provider: 'apple',
    issuers: APPLE.issuers,
    audiences: clientId ? [clientId] : [],
    keySet: APPLE.keySet,
    usesPkce: false,
    // `code id_token` + form_post: Apple posts the signed id_token straight to
    // the callback, so no client secret (team key) is needed on this server.
    authorizeUrl: ({ state, nonce, redirectUri }) => `${APPLE.authorizeUrl}?${query({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'name email',
      state,
      nonce,
    })}`,
    async idTokenFromCallback({ idToken }) {
      if (typeof idToken !== 'string' || !idToken) throw new OAuthError('invalid_token', 'The sign-in response was incomplete. Please try again.', 401);
      return idToken;
    },
  };
}

function standInWeb(provider) {
  return {
    provider,
    standIn: true,
    issuers: [STANDIN_ISSUER],
    audiences: [STANDIN_AUDIENCE],
    keySet: standInKeySet(),
    usesPkce: provider === 'google',
    authorizeUrl: ({ state, nonce, codeChallenge }) => `/api/oauth/web/standin/authorize?${query({
      provider, state, nonce, code_challenge: codeChallenge,
    })}`,
    async idTokenFromCallback({ code, verifier, idToken }) {
      if (provider === 'google') return redeemStandInCode({ code, verifier });
      if (typeof idToken !== 'string' || !idToken) throw new OAuthError('invalid_token', 'The sign-in response was incomplete. Please try again.', 401);
      return idToken;
    },
  };
}

/**
 * The provider implementation for one web sign-in attempt.
 * @param {'google'|'apple'} provider
 * @param {{ standIn?: boolean }} [options]
 * @returns the provider, or null when it is not configured
 */
export function webProvider(provider, { standIn = false } = {}) {
  if (!PROVIDERS.includes(provider)) return null;
  if (standIn) return standInWeb(provider);
  if (!configuredWebProviders()[provider]) return null;
  return provider === 'google' ? googleWeb() : appleWeb();
}
