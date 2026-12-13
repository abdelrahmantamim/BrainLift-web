import crypto from 'node:crypto';
import { betterAuth } from 'better-auth';
import dotenv from 'dotenv';
import { connect, query } from '../db/index.js';
import logger from '../utils/serverLogger.js';
import { hashPassword, verifyPassword } from '../utils/passwordHash.js';
import { configuredApiUrl, getWebAppUrl } from '../services/oauth/urls.js';

dotenv.config();

// Better Auth is handed something that looks like a pg Pool but resolves the
// process-wide pool on every use. It therefore never opens connections of its
// own, and keeps working when the pool is replaced (tests, reconnects).
const sharedPool = {
  connect: () => connect(),
  query: (text, params) => query(text, params),
  end: async () => {},
  on() { return sharedPool; },
};

export const auth = betterAuth({
  database: sharedPool,

  baseURL: configuredApiUrl() || 'https://api.getbrainlift.app',
  basePath: '/api/auth',
  secret: process.env.BETTER_AUTH_SECRET || process.env.JWT_SECRET,

  session: {
    expiresIn: 30 * 24 * 60 * 60, // seconds
    updateAge: 24 * 60 * 60,
  },

  emailAndPassword: {
    enabled: true,
    // Addresses are not confirmed by email. The consequence — a password
    // account does not prove ownership of its address — is handled when a
    // verified Google/Apple identity is linked (services/oauth/accounts.js).
    requireEmailVerification: false,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    // A reset is how an account is recovered, so it ends every existing session.
    revokeSessionsOnPasswordReset: true,
    password: {
      hash: hashPassword,
      // Accepts native hashes plus the legacy formats still in the database.
      verify: verifyPassword,
    },
    sendResetPassword: async ({ user, url, token }) => {
      const resetToken = token || new URL(url).pathname.split('/').pop();
      const { sendPasswordResetEmail } = await import('../services/email.service.js');
      await sendPasswordResetEmail(user.email, `${getWebAppUrl()}/auth/reset-password?token=${resetToken}`);
      logger.info('BetterAuth', 'Password reset email sent');
    },
  },

  user: {
    additionalFields: {
      // Privileged: only ever changed directly in the database. `input: false`
      // makes Better Auth ignore or reject it in any request body.
      role: {
        type: 'string',
        defaultValue: 'user',
        input: false,
      },
      metadata: {
        type: 'json',
        defaultValue: {},
        input: false,
      },
    },
  },

  advanced: {
    database: {
      // The user id is the one id used everywhere (profiles, study data), and
      // those columns are uuid. A function, not the 'uuid' preset: on
      // PostgreSQL the preset leaves id generation to a column default, and
      // these id columns are plain text without one.
      generateId: () => crypto.randomUUID(),
    },
  },
});
