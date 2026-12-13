// Server with Better Auth (ESM version)
import dotenv from 'dotenv';
// Load environment variables FIRST before any other imports
dotenv.config();
import { validateEnvironment } from './config/environments.js';
validateEnvironment();

import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import { fileURLToPath } from 'url';
import cookieParser from 'cookie-parser';

// Get __dirname equivalent in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Import our custom logger
import logger from './utils/serverLogger.js';
import { checkStorage } from './storage/index.js';

logger.info('Server', 'Starting BrainLift server with Better Auth...');
logger.info('Server', `Node version: ${process.version}`);
logger.info('Server', `Environment: ${process.env.NODE_ENV || 'development'}`);

// Initialize services
import { initializeServices } from './config/services.config.js';
import { databaseStatus } from './db/index.js';
import { dbOutageGuard } from './db/http.js';
import { installProcessGuards } from './db/processGuards.js';
import { initializeOcrPool } from './utils/initializeOcr.js';

// A dropped database connection must never take the process down.
installProcessGuards({ logger });

// Initialize core services synchronously (fast). The database pool connects
// on demand: if the database is not reachable yet the server still starts,
// answers 503 for data requests, and recovers by itself when it comes back.
try {
  logger.info('Server', 'Initializing services...');
  initializeServices();
  logger.info('Server', '✅ Services initialized');
} catch (error) {
  logger.error('Server', '❌ Failed to initialize services (continuing):', error.message);
  logger.error('Server', 'Stack trace:', error.stack);
}

// Delay heavy initialization until after server starts
let ocrInitialized = false;
const initializeBackgroundServices = async () => {
  if (!ocrInitialized) {
    try {
      logger.info('Server', 'Initializing background services...');
      await initializeOcrPool();
      ocrInitialized = true;
      logger.info('Server', '✅ Background services initialized');
    } catch (err) {
      logger.warn('Server', 'Background services initialization failed:', err.message);
    }
  }
};

// Setup multer for file uploads
import { createDynamicUpload } from './middleware/dynamicUpload.js';
const dynamicUpload = createDynamicUpload();

// Import routes
import createFilesRouter from './routes/files-better-auth.routes.js';
const filesRouter = createFilesRouter(dynamicUpload);
// Mobile files routes removed (was using deprecated Clerk/Convex)
import aiRouter from './routes/ai.routes.js';
import adminRouter from './routes/admin.routes.js';
import notificationsRouter from './routes/notifications.routes.js';
import userRouter from './routes/user.routes.js';
import quizRouter from './routes/quiz.routes.js';
import flashcardsRouter from './routes/flashcards.routes.js';
import createSyncRouter from './routes/sync.routes.js';
import chatRouter from './routes/chat.routes.js';
import betterAuthRouter from './routes/better-auth.routes.js';
import betterAuthSessionRouter from './routes/better-auth-session.routes.js';
import shareRouter from './routes/share.routes.js';
import foldersRouter from './routes/folders.routes.js';
import pdfRouter from './routes/pdf.routes.js';
import qrRouter from './routes/qr.routes.js';
import oauthRouter from './routes/oauth.routes.js';
import oauthWebRouter from './routes/oauth-web.routes.js';
import statsRouter from './routes/stats.routes.js';
import xpRouter from './routes/xp.routes.js';
import profileRouter from './routes/profile.routes.js';
import chartsRouter from './routes/charts.routes.js';
import featureFlagsRouter from './routes/feature-flags.routes.js';
import supportRouter from './routes/support.routes.js';
import webhookRouter from './routes/webhook.routes.js';

// Load model config
import { loadModelConfig } from './utils/modelConfig.js';
loadModelConfig();

// Guarantees a profiles row for the signed-in user
import { ensureProfile } from './middleware/syncUser.middleware.js';

// Import rate limiters
import {
  apiLimiter,
  chatLimiter,
  uploadLimiter,
  generationLimiter,
  userChatLimiter,
  userGenerationLimiter
} from './middleware/rateLimiter.middleware.js';

const app = express();
const PORT = parseInt(process.env.PORT) || 3001;
console.log(`[Server] PORT environment variable: ${process.env.PORT}`);
console.log(`[Server] Using PORT: ${PORT}`);

// Import XSS protection
import { sanitizeInput, validateContentType } from './middleware/xssProtection.middleware.js';

// Import error sanitizer
import { sanitizeError } from './middleware/errorSanitizer.middleware.js';

// Import security middleware
import { enforceHTTPS } from './middleware/security.middleware.js';

// How many reverse proxies sit in front of this server. Express derives the
// client address (req.ip) from X-Forwarded-For only as far as this allows, and
// rate limiting keys on req.ip — so a wrong value either lets clients spoof
// their address (too high) or makes everyone share the proxy's (too low).
// TRUST_PROXY: a hop count ("1" = one proxy, the default), "false" when the
// server is reached directly, or a list of proxy addresses/subnets.
function trustProxySetting() {
  const raw = (process.env.TRUST_PROXY ?? '1').trim();
  if (raw === '' || raw.toLowerCase() === 'false' || raw === '0') return false;
  // "true" would trust any X-Forwarded-For value a client sends; treat it as one hop.
  if (raw.toLowerCase() === 'true') return 1;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}
app.set('trust proxy', trustProxySetting());

// Enforce HTTPS in production
app.use(enforceHTTPS);

// Security middleware
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:", "blob:"],
      connectSrc: ["'self'", "wss:", "https:"],
      fontSrc: ["'self'", "https:", "data:"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
  },
}));

// CORS configuration
const isProduction = process.env.NODE_ENV === 'production';

const corsMiddleware = cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin) return callback(null, true);

    // Production origins (always included)
    const allowedOrigins = [
      'https://getbrainlift.app',  // Production web app
      'https://www.getbrainlift.app',
      'https://app.getbrainlift.app',
      'https://brain-lift-admin.vercel.app',  // Admin dashboard on Vercel
      'https://brain-lift-website.vercel.app',  // Web app on Vercel
      process.env.FRONTEND_URL,
      process.env.WEB_APP_URL,
      process.env.MOBILE_APP_URL,
      process.env.ADMIN_DASHBOARD_URL,  // Environment variable for admin dashboard
    ];

    // Development-only origins
    if (!isProduction) {
      allowedOrigins.push(
        'http://localhost:5173',  // Vite dev server
        'http://localhost:5174',  // Alternative Vite port
        'http://localhost:3000',  // Alternative web port
        'http://localhost:8081',
        'http://localhost:19006',
        'http://localhost:3002',  // Admin dashboard
        'exp://192.168.1.3:8081',
      );
    }

    const filtered = allowedOrigins.filter(Boolean);

    if (filtered.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      console.log(`[CORS] Blocked origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // Idempotency-Key lets the web app retry an upload or a save after a
  // dropped connection without doing it twice.
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie', 'Idempotency-Key', 'X-Requested-With'],
  // Headers the web app reads from cross-origin responses.
  exposedHeaders: ['Retry-After', 'RateLimit-Reset', 'RateLimit-Remaining', 'Idempotency-Replayed', 'Content-Disposition'],
});

// The OAuth redirect endpoints are reached by browser navigation and form
// posts (Apple posts its answer from appleid.apple.com), not by scripts, so
// the CORS allowlist does not apply to them. The code exchange is called by
// the web app's script and stays under it.
const isOAuthNavigation = (req) => req.path.startsWith('/api/oauth/web/') && req.path !== '/api/oauth/web/exchange';
app.use((req, res, next) => (isOAuthNavigation(req) ? next() : corsMiddleware(req, res, next)));

// Compression - skip for SSE (Server-Sent Events) responses
app.use(compression({
  filter: (req, res) => {
    // Don't compress SSE responses - they need to stream in real-time
    if (req.path.includes('/stream') || res.getHeader('Content-Type') === 'text/event-stream') {
      return false;
    }
    return compression.filter(req, res);
  }
}));

// Logging
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// File storage as last observed. Checked in the background (at start, then
// once a minute) so a health request never waits on a disk or a bucket.
let storageState = { ok: null, driver: String(process.env.STORAGE_DRIVER || 'local') };
function observeStorage() {
  checkStorage()
    .then((state) => {
      if (state.ok === false && storageState.ok !== false) logger.error('Storage', `File storage is not usable: ${state.error}`);
      storageState = state;
    })
    .catch((error) => {
      storageState = { ok: false, driver: storageState.driver, error: error.message };
    });
}
if (process.env.NODE_ENV !== 'test') {
  observeStorage();
  setInterval(observeStorage, 60_000).unref();
}

// Database and storage readiness as last observed (never waits for either).
// `ready` follows the database only: studying works without file storage.
function readiness() {
  const database = databaseStatus();
  return {
    ready: database.ok === true,
    database: database.ok === true ? 'ok' : database.ok === false ? 'unavailable' : 'unknown',
    storage: storageState.ok === true ? 'ok' : storageState.ok === false ? 'unavailable' : 'unknown',
    storageDriver: storageState.driver,
  };
}

// Health check - responds immediately. Always 200 while the process is alive
// (liveness); `ready` says whether the database is reachable (readiness).
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    ...readiness(),
    timestamp: new Date().toISOString(),
    service: 'ai-services',
    version: '2.0.0',
    port: PORT,
    env: process.env.NODE_ENV
  });
});

// Ready check - for Railway
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'ready',
    service: 'brainlift-server',
    version: '2.0.0'
  });
});

// API health check
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    ...readiness(),
    timestamp: new Date().toISOString(),
    service: 'ai-services-api',
    version: '2.0.0'
  });
});

// Catch all unmatched routes early to prevent middleware issues
app.get('*', (req, res, next) => {
  // Only catch GET requests that look like health checks
  if (req.method === 'GET' && req.path === '/ready') {
    // Readiness probe: 503 until the database answers.
    const state = readiness();
    res.status(state.ready ? 200 : 503).json({ status: state.ready ? 'ok' : 'unavailable', ...state });
  } else if (req.method === 'GET' && (req.path === '/healthz' || req.path === '/live')) {
    res.status(200).json({ status: 'ok' });
  } else {
    next();
  }
});

// Cookie parser (needed for Better Auth)
app.use(cookieParser());

// Body parsing middleware — 5MB to support base64 image uploads (avatars, chat backgrounds)
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Offline sync stores study text exactly as typed ("a < b", "<div>"); its
// router reads the body as parsed, not the HTML-stripped copy made below.
app.use('/api/sync', (req, res, next) => { req.syncBody = req.body; next(); });

// XSS Protection - sanitize all inputs
app.use(sanitizeInput);

// Database outage safety net: a request that hit an unreachable database is
// answered 503 + Retry-After, whatever its handler made of the failed lookup
// (never 401/404/an empty list). Must stay after the body parsers and before
// every route.
app.use(dbOutageGuard);

// Request logging. Sign-in redirects carry one-time codes in the query
// string; those never go to the log.
morgan.token('url', (req) => {
  const url = req.originalUrl || req.url || '';
  return /^\/api\/(oauth|auth)\//.test(url) ? url.split('?')[0] : url;
});
app.use(morgan('combined', {
  stream: { write: (message) => logger.info('HTTP', message.trim()) },
}));

// Apply global rate limiting (less restrictive)
app.use('/api/', apiLimiter);

// Sign-in and session routes (must come before other routes). Each credential
// endpoint carries its own limiter; reading or renewing a session and signing
// out are never counted against sign-in limits.
app.use('/api/auth/session', betterAuthSessionRouter);
app.use('/api/auth', betterAuthRouter);

// Import auth middleware for Better Auth
import { requireAuth } from './middleware/auth.middleware.js';
import { trackDeviceFingerprint, requireTrustedDevice } from './middleware/deviceFingerprint.middleware.js';

// API Key authentication middleware
import { authenticateAPI } from './middleware/apiAuth.middleware.js';

// Web paywall: blocks free-tier users on web sessions from feature endpoints.
// No-op for mobile sessions (preserves existing mobile behavior 1:1).
import { requirePaidWeb } from './middleware/requirePaidWeb.middleware.js';

// AI Service routes (protected by API key) - with AI generation rate limiting
app.use('/api/ai', authenticateAPI, generationLimiter, aiRouter);

// Webhook routes (no auth - uses own Bearer token auth)
app.use('/api/webhooks/revenuecat', express.json(), webhookRouter);

// Public routes (no auth required) - still need rate limiting
app.use('/api/share', apiLimiter, shareRouter);
app.use('/api/oauth/web', oauthWebRouter);
app.use('/api/oauth', oauthRouter);
app.use('/api/qr', apiLimiter, qrRouter);
app.use('/api/feature-flags', apiLimiter, featureFlagsRouter);

// Support/feedback routes (public contact endpoint + auth-protected routes)
app.post('/api/support/public-contact', apiLimiter, (req, res, next) => {
  // Forward to the support router's public-contact handler
  req.url = '/public-contact';
  supportRouter(req, res, next);
});
app.use('/api/support', requireAuth, apiLimiter, supportRouter);

// Protected routes (Better Auth required) - with specific rate limits
// /api/user contains both paywall-exempt (profile read, subscription) and gated (avatar, chat-background)
// routes — gating is applied inside the router, not at mount.
app.use('/api/user', requireAuth, trackDeviceFingerprint, ensureProfile, express.json({ limit: '10mb' }), userRouter);
app.use('/api/profile', requireAuth, trackDeviceFingerprint, ensureProfile, apiLimiter, express.json({ limit: '10mb' }), profileRouter);
app.use('/api/files', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, uploadLimiter, filesRouter);
app.use('/api/folders', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, apiLimiter, foldersRouter);
app.use('/api/quiz', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, generationLimiter, quizRouter);
app.use('/api/flashcards', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, generationLimiter, flashcardsRouter);
// Same chain as /api/flashcards, with its own per-account limiter inside the router.
app.use('/api/sync', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, createSyncRouter());
app.use('/api/chat', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, userChatLimiter, chatRouter);
app.get('/api/notifications/vapid-key', apiLimiter, (req, res) => {
  // No built-in key: a subscription made with a key this server cannot sign
  // for would never receive anything.
  const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
  if (!vapidPublicKey) {
    return res.status(503).json({ error: { message: 'Push notifications are not set up on this server.', code: 'PUSH_NOT_CONFIGURED' } });
  }
  res.json({ publicKey: vapidPublicKey });
});
app.use('/api/notifications', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, apiLimiter, notificationsRouter);
app.use('/api/pdf', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, uploadLimiter, pdfRouter); // PDF generation rate limiting
app.use('/api/stats', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, apiLimiter, statsRouter);
app.use('/api/xp', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, apiLimiter, xpRouter);
app.use('/api/charts', requireAuth, trackDeviceFingerprint, ensureProfile, requirePaidWeb, generationLimiter, chartsRouter);

// Admin routes. Every admin router is mounted inside adminRouter, behind its
// single administrator check; only /api/admin/auth is reachable without it.
app.use('/api/admin', adminRouter);

// Error handling - use sanitizeError middleware
app.use(sanitizeError);

// 404 handler
app.use((req, res) => {
  logger.warn('Server', `[404] Route not found: ${req.method} ${req.originalUrl}`);
  res.status(404).json({ error: { message: 'Route not found' } });
});

// Model config is now reloaded on-demand when admin updates assignments
// No need for periodic checks

// Start server - bind to 0.0.0.0 for Railway
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] HTTP server started successfully`);
  console.log(`[Server] Listening on 0.0.0.0:${PORT}`);
  console.log(`
🚀 AI Services Server running on port ${PORT}
🤖 Services: AI generation, file processing, notifications
🔐 Authentication: Better Auth
📊 Admin dashboard available
✅ Ready for production`);

  // Initialize heavy services after server is listening
  // Delay initialization more to ensure Railway doesn't kill the process
  setTimeout(() => {
    initializeBackgroundServices();
  }, 5000); // Increased delay to 5 seconds
});

// Handle server errors
server.on('error', (error) => {
  console.error('[Server] Failed to start:', error);
  if (error.code === 'EADDRINUSE') {
    console.error(`[Server] Port ${PORT} is already in use`);
  }
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

let isShuttingDown = false;

async function gracefulShutdown(signal) {
  // Prevent multiple shutdown attempts
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`\n[${signal}] Graceful shutdown initiated...`);

  // Stop accepting new connections
  server.close(async () => {
    console.log('[Shutdown] HTTP server closed');

    try {
      // Close the one PostgreSQL pool everything shares.
      const { closePool } = await import('./db/index.js');
      await closePool();
      console.log('[Shutdown] Database connections closed');

      // Clean up any other resources
      if (global.ocrPool) {
        await global.ocrPool.terminate();
        console.log('[Shutdown] OCR pool terminated');
      }

      console.log('[Shutdown] ✅ Graceful shutdown completed');
      // Exit cleanly - this is expected behavior, not an error
      process.exit(0);
    } catch (error) {
      console.error('[Shutdown] Error during cleanup:', error);
      process.exit(1);
    }
  });

  // Force shutdown after 10 seconds (matching PM2 config)
  setTimeout(() => {
    console.error('[Shutdown] ⚠️ Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

export default app;
