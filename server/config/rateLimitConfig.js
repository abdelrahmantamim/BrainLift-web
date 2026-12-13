import viralEventMonitor from '../services/viralEventMonitor.service.js';
import logger from '../utils/serverLogger.js';

// Rate limit defaults.
//
// What a limit is counted against is decided in middleware/rateLimiter.middleware.js:
// signed-in traffic is counted per user, anonymous traffic per client address,
// so many people behind one address (a school network) do not share a budget.
// `skipSuccessfulRequests` makes a limiter count failures only.
const DEFAULTS = {
  api: {
    windowMs: 15 * 60 * 1000,
    max: 600,
    message: 'Too many API requests, please try again later.'
  },
  // Failed attempts on credential endpoints other than sign-in (password
  // reset tokens, sign-in codes, provider tokens, change-password).
  auth: {
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: 'Too many failed attempts, please try again later.',
    skipSuccessfulRequests: true
  },
  // Failed sign-ins for one account from one address: what stops password guessing.
  signInAccount: {
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many failed sign-in attempts for this account. Please wait a few minutes and try again.',
    skipSuccessfulRequests: true
  },
  // Failed sign-ins from one address across all accounts. Deliberately loose:
  // a whole school can share one address, people mistype passwords, and once
  // this trips nobody at that address can sign in until the window ends. It
  // only has to slow down trying one password against very many accounts.
  signInAddress: {
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: 'Too many failed sign-in attempts from this network. Please wait a few minutes and try again.',
    skipSuccessfulRequests: true
  },
  signUp: {
    windowMs: 60 * 60 * 1000,
    max: 200,
    message: 'Too many accounts created from this network. Please try again later.'
  },
  // Reset emails requested for one address from one client.
  passwordResetRequest: {
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: 'Too many password reset requests. Please check your inbox or try again later.'
  },
  chat: {
    windowMs: 5 * 60 * 1000,
    max: 100,
    message: 'Too many chat messages, please slow down.'
  },
  upload: {
    windowMs: 60 * 60 * 1000,
    max: 50,
    message: 'Too many file uploads, please try again later.'
  },
  generation: {
    windowMs: 15 * 60 * 1000,
    max: 50,
    message: 'Too many generation requests, please try again later.'
  },
  userChat: {
    windowMs: 5 * 60 * 1000,
    max: 200,
    message: 'You have reached your chat message limit, please wait a few minutes.',
    requireAuth: true
  },
  userGeneration: {
    windowMs: 60 * 60 * 1000,
    max: 100,
    message: 'You have reached your content generation limit for this hour.',
    requireAuth: true
  },
  shareCreation: {
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many share links created. Please wait a minute and try again.',
    requireAuth: true
  },
  shareAccess: {
    windowMs: 60 * 1000,
    max: 120,
    message: 'Too many share access attempts. Please wait and try again.'
  }
};

const cloneDefaults = (limiterType) => ({ ...DEFAULTS[limiterType] });

// Live configuration (admin dashboard can change it at runtime)
let rateLimitConfig = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, cloneDefaults(key)]));

// Get current configuration
export const getRateLimitConfig = (limiterType) => {
  return rateLimitConfig[limiterType] || rateLimitConfig.api;
};

// Update configuration (for admin dashboard)
export const updateRateLimitConfig = (limiterType, newConfig) => {
  if (rateLimitConfig[limiterType]) {
    rateLimitConfig[limiterType] = {
      ...rateLimitConfig[limiterType],
      ...newConfig
    };
    logger.info('RateLimitConfig', `Updated ${limiterType} config`, rateLimitConfig[limiterType]);
    return true;
  }
  return false;
};

// Get all configurations
export const getAllRateLimitConfigs = () => {
  return { ...rateLimitConfig };
};

// Reset to defaults
export const resetRateLimitConfig = (limiterType) => {
  if (limiterType && DEFAULTS[limiterType]) {
    rateLimitConfig[limiterType] = cloneDefaults(limiterType);
  } else if (!limiterType) {
    rateLimitConfig = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, cloneDefaults(key)]));
  }
};

// Viral surge multiplier for rate limits
let viralSurgeMultiplier = 1.0;

// Enable surge protection (reduce limits)
export const enableSurgeProtection = () => {
  viralSurgeMultiplier = 0.3; // Reduce limits to 30% during viral events
  logger.warn('RateLimitConfig', 'SURGE PROTECTION ENABLED - Rate limits reduced to 30%');
};

// Disable surge protection (restore normal limits)
export const disableSurgeProtection = () => {
  viralSurgeMultiplier = 1.0;
  logger.info('RateLimitConfig', 'Surge protection disabled - Rate limits restored to normal');
};

// Get adjusted rate limit based on viral status
export const getAdjustedRateLimit = (limiterType) => {
  const config = getRateLimitConfig(limiterType);
  if (viralSurgeMultiplier < 1.0) {
    return {
      ...config,
      max: Math.max(1, Math.floor(config.max * viralSurgeMultiplier)),
      message: config.message + ' (Viral surge protection active)'
    };
  }
  return config;
};

// Listen for viral events
viralEventMonitor.on('viral-event-started', () => {
  enableSurgeProtection();
});

viralEventMonitor.on('viral-event-ended', () => {
  disableSurgeProtection();
});

export default {
  getRateLimitConfig,
  updateRateLimitConfig,
  getAllRateLimitConfigs,
  resetRateLimitConfig,
  enableSurgeProtection,
  disableSurgeProtection,
  getAdjustedRateLimit
};