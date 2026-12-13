// Administrator access has one implementation: `requireAdmin` in
// auth.middleware.js (a signed-in session whose `"user".role` is 'admin' in
// the database right now). The names below are what the admin routers and the
// in-app admin routes import; they are all that same check.
import { requireAdmin } from './auth.middleware.js';

export { requireAdmin };
export const requireAdminAuth = requireAdmin;
export const requireSessionAdmin = requireAdmin;
