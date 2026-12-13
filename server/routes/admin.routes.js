import express from 'express';
import { requireAdmin } from '../middleware/auth.middleware.js';
import adminRateLimitRouter from './admin-ratelimit.routes.js';
import adminAuthRouter from './admin-auth.routes.js';
import adminModelsRouter from './admin-models.routes.js';
import adminUsersRouter from './admin-users.routes.js';
import adminStatsRouter from './admin-stats.routes.js';
import adminNotificationsRouter from './admin-notifications.routes.js';
import adminFilesRouter from './admin-files.routes.js';
import adminServerRouter from './admin-server.routes.js';
import adminSubscriptionLimitsRouter from './admin-subscription-limits.routes.js';
import adminModerationRouter from './admin-moderation.routes.js';
import adminViralRouter from './admin-viral.routes.js';
import adminCircuitBreakerRouter from './admin-circuit-breaker.routes.js';

const router = express.Router();

// Signing in and out is the only part of /api/admin reachable without being
// an administrator.
router.use('/auth', adminAuthRouter);

// Everything below — including any admin router added later — requires a
// signed-in session whose user has role 'admin' in the database right now.
// The check sits here, once, so no router can be mounted without it.
router.use(requireAdmin);

router.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    message: 'Admin routes active',
    admin: {
      id: req.adminId,
      email: req.adminEmail,
      role: req.adminRole
    }
  });
});

router.use('/models', adminModelsRouter);
router.use('/users', adminUsersRouter);
router.use('/stats', adminStatsRouter);
router.use('/notifications', adminNotificationsRouter);
router.use('/files', adminFilesRouter);
router.use('/server', adminServerRouter);
router.use('/subscription-limits', adminSubscriptionLimitsRouter);
router.use('/moderation', adminModerationRouter);
router.use('/viral', adminViralRouter);
router.use('/circuit-breaker', adminCircuitBreakerRouter);

// Rate limit management lives at the router root
router.use('/', adminRateLimitRouter);

export default router;
