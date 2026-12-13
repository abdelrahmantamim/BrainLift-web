export const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.getbrainlift.app/api';
export const APP_NAME = 'BrainLift';
// Mobile app store links (also hardcoded across the landing pages — prefer
// importing these when touching those pages).
export const APP_STORE_URL = 'https://apps.apple.com/app/brainlift';
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.brainlift.app';

// The signed-in session of this browser. Exactly one user at a time; both are
// removed on sign-out. Other code reads these literal names, so do not rename.
export const TOKEN_KEY = 'authToken';
export const USER_KEY = 'user_data';

// Set when someone signs out here, removed on the next sign-in. While it is
// set the app never restores a session from a leftover cookie, so an offline
// sign-out stays signed out when the connection returns.
export const SIGNED_OUT_KEY = 'brainlift:signed-out';
// Session tokens whose server-side sign-out could not be delivered (offline).
// Retried when the connection returns, then removed.
export const PENDING_SIGN_OUT_KEY = 'brainlift:pending-signout';
// Last feature flags the server returned (app-wide, not per user).
export const FEATURE_FLAGS_KEY = 'brainlift:feature-flags';
// Everything else kept in localStorage for a user lives under
// `${USER_STORAGE_PREFIX}<userId>:<name>` (see lib/userStorage.ts).
export const USER_STORAGE_PREFIX = 'brainlift:user:';

// sessionStorage (per tab, survives the OAuth round trip).
export const INTENDED_PATH_KEY = 'brainlift:intended-path';
export const AUTH_NOTICE_KEY = 'brainlift:auth-notice';
export const OAUTH_PROVIDER_KEY = 'brainlift:oauth-provider';

// Keys older builds shared between every account on the browser. Never
// written any more; removed whenever a session starts or ends.
export const LEGACY_SHARED_KEYS = [
  'server_subscription_cache',
  'lastKnownLevel',
  'lastKnownAchievements',
  'refresh_token',
] as const;
