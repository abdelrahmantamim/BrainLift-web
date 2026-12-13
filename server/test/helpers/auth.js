/**
 * Signed-in users for integration tests.
 *
 * `createTestUser(pool)` writes what a real account consists of — a `"user"`
 * row, the `profiles` row with the same id, optionally a password credential,
 * and a live `session` row — and returns the session token in both forms the
 * server accepts (bearer header and cookie).
 */
import crypto from 'node:crypto';
import { hashPassword } from '../../utils/passwordHash.js';

export const SESSION_COOKIE = 'better-auth.session_token';

/**
 * @param {import('pg').Pool | import('pg').PoolClient} pool
 * @param {object} [options]
 * @param {string} [options.email]        defaults to a unique @example.test address
 * @param {string} [options.name]
 * @param {'user'|'admin'} [options.role]
 * @param {string} [options.tier]         profiles.subscription_tier; anything but 'free' passes the web paywall
 * @param {string|null} [options.studentType]  null leaves the study level unset (as for a brand-new OAuth user)
 * @param {string} [options.password]     when given, a credential account is created so the user can sign in
 * @param {boolean} [options.emailVerified]
 * @param {'web'|'mobile'} [options.platform]
 * @returns {Promise<{ id: string, email: string, name: string, token: string, cookie: string, sessionId: string }>}
 */
export async function createTestUser(pool, {
  email,
  name = 'Test User',
  role = 'user',
  tier = 'premium',
  studentType = 'high_school',
  password,
  emailVerified = false,
  platform = 'web',
} = {}) {
  const id = crypto.randomUUID();
  const address = (email ?? `user-${id.slice(0, 8)}@example.test`).toLowerCase();

  await pool.query(
    `INSERT INTO "user" (id, email, name, "emailVerified", role, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
    [id, address, name, emailVerified, role],
  );

  await pool.query(
    `INSERT INTO profiles (id, email, full_name, student_type, subscription_tier, preferences, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
    [id, address, name, studentType, tier],
  );

  if (password) {
    await pool.query(
      `INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, 'credential', $2, $3, NOW(), NOW())`,
      [crypto.randomUUID(), id, await hashPassword(password)],
    );
  }

  const { token, sessionId } = await createTestSession(pool, id, { platform });
  return { id, email: address, name, token, cookie: `${SESSION_COOKIE}=${token}`, sessionId };
}

/** Add another live session (another device) for an existing user. */
export async function createTestSession(pool, userId, { platform = 'web', expiresAt } = {}) {
  const sessionId = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('hex');
  await pool.query(
    `INSERT INTO session (id, token, "userId", "expiresAt", "createdAt", "updatedAt", platform)
     VALUES ($1, $2, $3, $4, NOW(), NOW(), $5)`,
    [sessionId, token, userId, expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), platform],
  );
  return { token, sessionId, cookie: `${SESSION_COOKIE}=${token}` };
}

/** `{ Authorization: 'Bearer <token>' }` for supertest's `.set()`. */
export function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

/**
 * The sign-in part of the server as server.js wires it: the same global
 * middleware in the same order, the real routers, and one protected probe
 * route (`GET /api/protected/whoami`). Modules are imported on first use so
 * tests that only need `createTestUser` do not load the routers.
 *
 * @param {object} [options]
 * @param {number|false} [options.trustProxy]  as TRUST_PROXY: hops of X-Forwarded-For to believe
 * @param {boolean} [options.admin]            also mount /api/admin (loads every admin router)
 */
export async function createAuthTestApp({ trustProxy = false, admin = false } = {}) {
  const [
    { default: express },
    { default: cookieParser },
    { sanitizeInput },
    { dbOutageGuard },
    limiters,
    { requireAuth },
    { ensureProfile },
    { default: sessionRouter },
    { default: authRouter },
    { default: oauthWebRouter },
    { default: oauthRouter },
    { default: profileRouter },
    { default: featureFlagsRouter },
  ] = await Promise.all([
    import('express'),
    import('cookie-parser'),
    import('../../middleware/xssProtection.middleware.js'),
    import('../../db/http.js'),
    import('../../middleware/rateLimiter.middleware.js'),
    import('../../middleware/auth.middleware.js'),
    import('../../middleware/syncUser.middleware.js'),
    import('../../routes/better-auth-session.routes.js'),
    import('../../routes/better-auth.routes.js'),
    import('../../routes/oauth-web.routes.js'),
    import('../../routes/oauth.routes.js'),
    import('../../routes/profile.routes.js'),
    import('../../routes/feature-flags.routes.js'),
  ]);

  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(cookieParser());
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));
  app.use(sanitizeInput);
  app.use(dbOutageGuard);
  app.use('/api/', limiters.apiLimiter);

  app.use('/api/auth/session', sessionRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/oauth/web', oauthWebRouter);
  app.use('/api/oauth', oauthRouter);
  app.use('/api/feature-flags', featureFlagsRouter);
  app.use('/api/profile', requireAuth, ensureProfile, limiters.apiLimiter, profileRouter);
  app.get('/api/protected/whoami', requireAuth, ensureProfile, (req, res) => {
    res.json({ userId: req.userId, email: req.user.email, role: req.user.role });
  });
  if (admin) {
    const { default: adminRouter } = await import('../../routes/admin.routes.js');
    app.use('/api/admin', adminRouter);
  }

  app.use((req, res) => res.status(404).json({ error: { message: 'Route not found' } }));
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    res.status(error.status || 500).json({ error: { message: error.message || 'Internal server error' } });
  });
  return app;
}
