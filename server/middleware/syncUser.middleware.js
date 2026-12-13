// Guarantees that the signed-in user has a `profiles` row.
//
// The user id is the same value everywhere: `"user".id`, `profiles.id` and the
// owner column of every study table. Accounts are created together with their
// profile, so this is a safety net (accounts that predate that, or a sign-up
// whose profile insert was interrupted) and nothing more: one insert-if-missing.

import { query } from '../db/index.js';
import logger from '../utils/serverLogger.js';
import { isServiceUnavailable, sendServiceUnavailable } from './auth.middleware.js';

// Users whose profile is known to exist, so the common case costs no query.
const ensured = new Map();
const ENSURED_TTL_MS = 10 * 60 * 1000;
const ENSURED_MAX_ENTRIES = 10_000;

function remember(userId) {
  if (ensured.size >= ENSURED_MAX_ENTRIES) ensured.clear();
  ensured.set(userId, Date.now());
}

function isRemembered(userId) {
  const at = ensured.get(userId);
  if (at === undefined) return false;
  if (Date.now() - at < ENSURED_TTL_MS) return true;
  ensured.delete(userId);
  return false;
}

/** Forget cached knowledge about a user (account deletion, tests). */
export function forgetEnsuredProfile(userId) {
  if (userId === undefined) ensured.clear();
  else ensured.delete(userId);
}

/**
 * Insert the profile for a user unless it exists.
 * `studentType` is only written when given; a new Google/Apple account passes
 * null so the app asks for the study level.
 * @param {{ query: Function }} [executor]  a transaction client; defaults to the shared pool
 */
export async function insertProfileIfMissing({ id, email, name, avatarUrl = null, studentType }, executor) {
  const run = executor ? (text, params) => executor.query(text, params) : query;
  const columns = ['id', 'email', 'full_name', 'avatar_url', 'subscription_tier', 'preferences', 'created_at', 'updated_at'];
  const values = ['$1::uuid', '$2', '$3', '$4', `'free'`, `'{}'::jsonb`, 'NOW()', 'NOW()'];
  const params = [id, email, name || email, avatarUrl];
  if (studentType !== undefined) {
    columns.push('student_type');
    values.push('$5');
    params.push(studentType);
  }
  await run(
    `INSERT INTO profiles (${columns.join(', ')}) VALUES (${values.join(', ')}) ON CONFLICT (id) DO NOTHING`,
    params,
  );
}

export async function ensureProfile(req, res, next) {
  if (!req.user || !req.user.id) return next();

  const userId = req.user.id;
  req.userId = userId;

  // The session lookup already joined the profile; its answer is fresher than
  // the cache, which only serves requests authenticated some other way.
  if (req.profileExists === true) return next();
  if (req.profileExists === undefined && isRemembered(userId)) return next();

  try {
    // Accounts that reach this path predate "profile created with the
    // account"; they keep the study level those accounts always started with.
    await insertProfileIfMissing({
      id: userId,
      email: req.user.email,
      name: req.user.name,
      studentType: 'high_school',
    });
    remember(userId);
    req.profileExists = true;
    return next();
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    logger.error('EnsureProfile', 'Could not create the profile row:', error);
    return res.status(500).json({ error: { message: 'Could not load your profile', code: 'PROFILE_ERROR' } });
  }
}

// The share router still imports the previous name. Remove with its last importer.
