// Rate limiting.
//
// Who a request is counted against:
//   - a signed-in request (after requireAuth)  → the user
//   - any other request                        → the client address
// The client address is Express's proxy-aware `req.ip` (see TRUST_PROXY in
// server.js); a raw X-Forwarded-For header is never read, since anyone can
// send one.
//
// Many people share one address on a school network, so nothing here lets
// ordinary use by one person eat the budget of the others:
//   - the general API limit is per session token, with a larger shared budget
//     for signed-out requests and a much higher ceiling per address;
//   - upload/generation limits count the expensive requests only, per user;
//   - sign-in counts FAILED attempts only — tightly per (address + email),
//     loosely per address. A successful sign-in clears that account's count.
//
// Every refusal is HTTP 429 with a Retry-After header and the standard
// error envelope.

import crypto from 'node:crypto';
import net from 'node:net';
import rateLimit from 'express-rate-limit';
import { getRateLimitConfig, getAdjustedRateLimit } from '../config/rateLimitConfig.js';

// The per-address ceiling of the general API limit, as a multiple of the per-client limit.
const API_ADDRESS_CEILING_FACTOR = 20;
// The budget all signed-out requests from one address share, as a multiple of the per-client limit.
const API_ANONYMOUS_FACTOR = 5;

/** Fixed-window counter store that can also forget every key matching a predicate. */
class WindowStore {
  constructor() {
    this.windowMs = 60_000;
    this.hits = new Map();
    this.localKeys = true;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  #live(key) {
    const entry = this.hits.get(key);
    if (!entry) return undefined;
    if (entry.resetTime.getTime() <= Date.now()) {
      this.hits.delete(key);
      return undefined;
    }
    return entry;
  }

  #sweep() {
    const now = Date.now();
    for (const [key, entry] of this.hits) {
      if (entry.resetTime.getTime() <= now) this.hits.delete(key);
    }
  }

  async get(key) {
    const entry = this.#live(key);
    return entry ? { totalHits: entry.totalHits, resetTime: entry.resetTime } : undefined;
  }

  async increment(key) {
    let entry = this.#live(key);
    if (!entry) {
      if (this.hits.size >= 50_000) this.#sweep();
      entry = { totalHits: 0, resetTime: new Date(Date.now() + this.windowMs) };
      this.hits.set(key, entry);
    }
    entry.totalHits += 1;
    return { totalHits: entry.totalHits, resetTime: entry.resetTime };
  }

  async decrement(key) {
    const entry = this.#live(key);
    if (entry && entry.totalHits > 0) entry.totalHits -= 1;
  }

  async resetKey(key) {
    this.hits.delete(key);
  }

  async resetAll() {
    this.hits.clear();
  }

  resetWhere(predicate) {
    let removed = 0;
    for (const key of this.hits.keys()) {
      if (predicate(key)) {
        this.hits.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

/**
 * The client address a limit is counted against. IPv6 clients are grouped by
 * /64, because one subscriber controls that whole range.
 */
export function clientAddress(req) {
  let ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (net.isIPv6(ip)) {
    const [head, tail = ''] = ip.split('::');
    const groups = head.split(':').filter(Boolean);
    if (ip.includes('::')) {
      const tailGroups = tail.split(':').filter(Boolean);
      while (groups.length + tailGroups.length < 8) groups.push('0');
      groups.push(...tailGroups);
    }
    return `${groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
  }
  return ip;
}

const addressKey = (req) => `ip:${clientAddress(req)}`;
const userOrAddressKey = (req) => (req.userId ? `u:${req.userId}` : addressKey(req));

function presentedToken(req) {
  const header = req.headers?.authorization;
  if (typeof header === 'string' && /^Bearer\s+\S/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim();
  const cookie = req.cookies?.['better-auth.session_token'];
  return typeof cookie === 'string' && cookie ? cookie : null;
}

// The token is not validated yet when the general limiter runs; hashing keeps
// it out of memory dumps and bounds the key length.
const clientKey = (req) => {
  const token = presentedToken(req);
  return token ? `t:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 32)}` : addressKey(req);
};

const emailOf = (req) => (typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 320) : '');
const accountKey = (req) => `acct:${emailOf(req)}|${clientAddress(req)}`;

function rateLimited(message) {
  return (req, res) => {
    const resetAt = req.rateLimit?.resetTime instanceof Date ? req.rateLimit.resetTime.getTime() : Date.now() + 60_000;
    const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({
      error: { message, code: 'RATE_LIMITED', retryAfter, retryable: true },
    });
  };
}

const isHealthCheck = (req) => req.path === '/health' || req.path === '/api/health';

const built = new Map();

/**
 * A limiter for one entry of rateLimitConfig. Its limit is read on every
 * request, so changes made from the admin dashboard (and surge protection)
 * apply immediately; a changed window rebuilds the limiter.
 *
 * @param {string} name  unique name of this limiter (also used for resets)
 * @param {object} spec
 * @param {string} spec.type            key into rateLimitConfig
 * @param {(req) => string} spec.key
 * @param {(req) => boolean} [spec.counts]   only requests for which this returns true are counted
 * @param {number} [spec.factor]        multiply the configured max (address ceilings)
 * @param {boolean} [spec.surge]        apply viral surge protection (never for sign-in limits)
 * @param {(req, res) => boolean} [spec.succeeded]  what "successful" means when the config skips successes
 */
function limiter(name, spec) {
  const flag = Symbol(name);
  const readConfig = () => (spec.surge === false ? getRateLimitConfig(spec.type) : getAdjustedRateLimit(spec.type));

  const build = () => {
    const config = readConfig();
    const store = new WindowStore();
    const instance = rateLimit({
      windowMs: config.windowMs || 15 * 60 * 1000,
      limit: () => Math.max(1, Math.floor((readConfig().max || 100) * (spec.factor || 1))),
      standardHeaders: true,
      legacyHeaders: false,
      store,
      keyGenerator: spec.key,
      skipSuccessfulRequests: config.skipSuccessfulRequests === true,
      skipFailedRequests: config.skipFailedRequests === true,
      requestWasSuccessful: spec.succeeded ?? ((req, res) => res.statusCode < 400),
      skip: (req) => {
        if (isHealthCheck(req)) return true;
        if (config.requireAuth && !req.userId) return true;
        return spec.counts ? !spec.counts(req) : false;
      },
      handler: (req, res) => rateLimited(readConfig().message || 'Too many requests, please try again later.')(req, res),
    });
    return { instance, store, windowMs: config.windowMs, skipSuccessful: config.skipSuccessfulRequests === true };
  };

  const current = () => {
    const config = readConfig();
    let entry = built.get(name);
    if (!entry || entry.windowMs !== config.windowMs || entry.skipSuccessful !== (config.skipSuccessfulRequests === true)) {
      entry = build();
      built.set(name, entry);
    }
    return entry;
  };
  current();

  const middleware = (req, res, next) => {
    // Mounted twice on one path (globally and on a router): count once.
    if (req[flag]) return next();
    req[flag] = true;
    return current().instance(req, res, next);
  };
  middleware.limiterName = name;
  middleware.resetKey = (key) => current().store.resetKey(key);
  return middleware;
}

const chain = (...middlewares) => (req, res, next) => {
  let index = 0;
  const step = (error) => {
    if (error) return next(error);
    const middleware = middlewares[index++];
    return middleware ? middleware(req, res, step) : next();
  };
  step();
};

// ---- General API ----------------------------------------------------------

const hasToken = (req) => presentedToken(req) !== null;
const apiPerClient = limiter('api', { type: 'api', key: clientKey, counts: hasToken });
// Requests without a token (sign-in pages, shared links) can only be told
// apart by address, so a whole network shares this budget; it is sized for one.
const apiAnonymous = limiter('api:anonymous', {
  type: 'api', key: addressKey, factor: API_ANONYMOUS_FACTOR, counts: (req) => !hasToken(req),
});
const apiPerAddress = limiter('api:address', { type: 'api', key: addressKey, factor: API_ADDRESS_CEILING_FACTOR });
const apiLimiter = chain(apiPerAddress, apiAnonymous, apiPerClient);

// ---- Expensive work, counted per user --------------------------------------

const isPost = (req) => req.method === 'POST';
// Every POST to the AI service is model work; on the study routers only the
// endpoints that produce content are (saving an attempt or a session is not).
const isGenerationRequest = (req) => isPost(req)
  && (req.baseUrl === '/api/ai' || /generat|analy[sz]e|render|\/test\b/i.test(req.path));

const chatLimiter = limiter('chat', { type: 'chat', key: userOrAddressKey, counts: isPost });
// Mounted on whole routers (files, pdf); listing and reading are not uploads.
const uploadLimiter = limiter('upload', { type: 'upload', key: userOrAddressKey, counts: isPost });
// Mounted on whole routers (quiz, flashcards, charts); studying is not generating.
const generationLimiter = limiter('generation', { type: 'generation', key: userOrAddressKey, counts: isGenerationRequest });
const shareCreationLimiter = limiter('shareCreation', { type: 'shareCreation', key: userOrAddressKey });
const shareAccessLimiter = limiter('shareAccess', { type: 'shareAccess', key: userOrAddressKey });
const userChatLimiter = limiter('userChat', { type: 'userChat', key: userOrAddressKey });
const userGenerationLimiter = limiter('userGeneration', { type: 'userGeneration', key: userOrAddressKey });

// ---- Sign-in and other credential endpoints ---------------------------------

// Only "wrong credentials" is a failed attempt. Validation errors, outages
// (503) and refusals by another limiter are not guesses and are not counted.
// The sign-in handlers say so explicitly, because the status they answer with
// is fixed by what existing clients expect.
const CREDENTIALS_REJECTED = 'credentialsRejected';
const markCredentialsRejected = (res) => { res.locals[CREDENTIALS_REJECTED] = true; };
const credentialsAccepted = (req, res) => res.locals?.[CREDENTIALS_REJECTED] !== true;

const signInPerAccount = limiter('signIn:account', {
  type: 'signInAccount', key: accountKey, surge: false, succeeded: credentialsAccepted,
});
const signInPerAddress = limiter('signIn:address', {
  type: 'signInAddress', key: addressKey, surge: false, succeeded: credentialsAccepted,
});

// A correct password proves the earlier misses were the owner's typos.
const forgiveOnSuccess = (req, res, next) => {
  const key = accountKey(req);
  res.on('finish', () => {
    if (res.statusCode < 300) signInPerAccount.resetKey(key).catch(() => {});
  });
  next();
};

/** For POST sign-in endpoints that take `{ email, password }`. */
const signInLimiter = chain(signInPerAddress, signInPerAccount, forgiveOnSuccess);

const signUpLimiter = limiter('signUp', { type: 'signUp', key: addressKey, surge: false });

const passwordResetRequestLimiter = limiter('passwordResetRequest', {
  type: 'passwordResetRequest', key: accountKey, surge: false,
});

// Failed attempts (any 4xx other than 429) on the remaining credential
// endpoints: reset tokens, sign-in codes, provider tokens, change-password.
const authLimiter = limiter('auth', {
  type: 'auth',
  key: userOrAddressKey,
  surge: false,
  succeeded: (req, res) => res.statusCode < 400 || res.statusCode === 429 || res.statusCode >= 500,
});

// ---- Administration ---------------------------------------------------------

const allLimiters = [
  apiPerClient, apiAnonymous, apiPerAddress, chatLimiter, uploadLimiter, generationLimiter, shareCreationLimiter,
  shareAccessLimiter, userChatLimiter, userGenerationLimiter, signInPerAccount, signInPerAddress,
  signUpLimiter, passwordResetRequestLimiter, authLimiter,
];

/**
 * Forget the counters of one person: `identifier` is a user id, an email
 * address or a client address. Used by the admin dashboard to unblock someone.
 */
const resetKeyAcrossAllLimiters = async (identifier) => {
  const value = String(identifier).trim();
  const email = value.toLowerCase();
  const matches = (key) =>
    key === `u:${value}` || key === `ip:${value}` || key === value || key.startsWith(`acct:${email}|`) || key.endsWith(`|${value}`);

  return allLimiters.map((middleware) => {
    const store = built.get(middleware.limiterName)?.store;
    const removed = store ? store.resetWhere(matches) : 0;
    return { limiter: middleware.limiterName, reset: removed > 0, removed };
  });
};

/** Clear every counter (tests). */
const resetAllLimiters = async () => {
  for (const entry of built.values()) await entry.store.resetAll();
};

// Kept for callers that build their own limiter from an options object.
const createLimiter = (options = {}) => rateLimit({
  windowMs: options.windowMs || 15 * 60 * 1000,
  limit: options.max || 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: addressKey,
  skipSuccessfulRequests: options.skipSuccessfulRequests === true,
  skipFailedRequests: options.skipFailedRequests === true,
  skip: isHealthCheck,
  handler: rateLimited(options.message || 'Too many requests, please try again later.'),
});

const createUserLimiter = (options = {}) => rateLimit({
  windowMs: options.windowMs || 15 * 60 * 1000,
  limit: options.max || 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrAddressKey,
  skipSuccessfulRequests: options.skipSuccessfulRequests === true,
  skipFailedRequests: options.skipFailedRequests === true,
  skip: (req) => Boolean(options.requireAuth) && !req.userId,
  handler: rateLimited(options.message || 'Too many requests, please try again later.'),
});

export {
  apiLimiter,
  authLimiter,
  signInLimiter,
  markCredentialsRejected,
  signUpLimiter,
  passwordResetRequestLimiter,
  chatLimiter,
  uploadLimiter,
  generationLimiter,
  shareCreationLimiter,
  shareAccessLimiter,
  userChatLimiter,
  userGenerationLimiter,
  createLimiter,
  createUserLimiter,
  resetKeyAcrossAllLimiters,
  resetAllLimiters
};
