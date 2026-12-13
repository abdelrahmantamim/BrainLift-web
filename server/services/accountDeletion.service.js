/**
 * Account data inventory
 *
 * A user has one id: the UUID in "user".id, which is also profiles.id and the
 * owner column of every application table (`userId` below; `authUserId` is the
 * same value and only kept so callers can pass `req.user.id` explicitly).
 * Files are represented by files rows; file_chunks depend on files and the
 * stored object is files.path in file storage (server/storage). Chat messages
 * depend on chat_conversations;
 * flashcards/progress/sessions depend on decks; quiz attempts/results depend on
 * quizzes. The remaining tables below own progress, activity, notifications,
 * sharing/import history, generated content and device records directly by
 * user_id. Parent deletion is deliberately last so FK cascades can supplement
 * (but never replace) the checked deletes.
 *
 * Recovery: storage is removed before its manifest row, every database delete
 * is idempotent, and the auth transaction runs last. A failure therefore keeps
 * the user/session available to retry. File storage and Postgres
 * cannot share a transaction; a successful storage removal followed by a DB
 * failure is safe because the retained files row preserves the retry manifest.
 */
import { db } from '../db/index.js';
import sharedPool from '../utils/pgPool.js';
import { getStorage } from '../storage/index.js';

export class AccountDeletionError extends Error {
  constructor(stage, cause) {
    super(`Account deletion failed at ${stage}`, { cause });
    this.name = 'AccountDeletionError';
    this.code = 'ACCOUNT_DELETION_RETRYABLE';
    this.stage = stage;
  }
}

const OWNED_TABLES = [
  'quiz_attempts', 'quiz_results', 'flashcard_progress', 'flashcard_sessions',
  'xp_transactions', 'activity_logs', 'notifications', 'notification_history',
  'notification_preferences', 'push_tokens', 'push_notifications',
  'notification_queue',
  'user_recent_activities', 'user_study_sessions', 'user_daily_goals',
  'user_achievements', 'user_stats_daily', 'generated_pdfs', 'study_sessions',
  'import_tracking', 'imported_content', 'share_events',
  'moderation_queue', 'shareable_links', 'device_fingerprints', 'quizzes',
  'flashcard_decks', 'folders',
  'chat_conversations',
];
const REQUIRED_COLUMNS = {
  files: ['id', 'path', 'user_id'],
  profiles: ['id'],
  ...Object.fromEntries(OWNED_TABLES.map(table => [table, ['user_id']])),
  content_reports: ['reporter_id'],
  share_tracking: ['sender_id', 'recipient_email'],
  user_blocklist: ['user_id', 'blocked_user_id'],
  spam_confirmations: ['recipient_id', 'sender_id'],
};
const CORE_TABLES = new Set(['files', 'profiles']);

// Tables kept from before ids were unified. Nothing reads them any more, but
// they still hold the person's id/email, so deleting the account clears them.
const LEGACY_TABLES = {
  legacy_users: 'id',
  legacy_auth_id_mapping: 'uuid',
  legacy_user_ids: 'new_id',
};

async function checked(stage, query) {
  const { error } = await query;
  if (error) throw new AccountDeletionError(stage, error);
}

/**
 * @param {object} options
 * @param {string} options.userId       the signed-in user's id
 * @param {string} [options.authUserId] defaults to userId (they are the same id)
 * @param {object} [options.tables]     table helper; defaults to the shared `db`
 * @param {object} [options.authPool]   `{ query, connect }`; defaults to the shared pool
 * @param {object} [options.storage]    file storage; defaults to getStorage()
 */
export async function deleteAccountData({
  userId,
  authUserId = userId,
  tables = db,
  authPool = sharedPool,
  storage,
}) {
  if (!userId || !authUserId) {
    throw new AccountDeletionError('identity', new Error('Missing authenticated identity'));
  }

  let existingTables;
  let legacyTables;
  try {
    const { rows } = await authPool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [[...Object.keys(REQUIRED_COLUMNS), ...Object.keys(LEGACY_TABLES)]],
    );
    const columnsByTable = new Map();
    for (const { table_name: table, column_name: column } of rows) {
      if (!columnsByTable.has(table)) columnsByTable.set(table, new Set());
      columnsByTable.get(table).add(column);
    }
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const actual = columnsByTable.get(table);
      if (!actual) {
        if (CORE_TABLES.has(table)) throw new Error(`Missing required table ${table}`);
        continue;
      }
      if (columns.some(column => !actual.has(column))) {
        throw new Error(`Unexpected ownership schema for ${table}`);
      }
    }
    existingTables = new Set(columnsByTable.keys());
    legacyTables = Object.entries(LEGACY_TABLES)
      .filter(([table, column]) => columnsByTable.get(table)?.has(column));
  } catch (error) {
    throw new AccountDeletionError('schema-inventory', error);
  }

  const { data: files, error: filesError } = await tables
    .from('files').select('id, path').eq('user_id', userId);
  if (filesError) throw new AccountDeletionError('file-manifest', filesError);

  const { data: profile, error: profileError } = await tables
    .from('profiles').select('email').eq('id', userId).maybeSingle();
  if (profileError) throw new AccountDeletionError('profile-manifest', profileError);

  const paths = [...new Set((files || []).map(file => file.path).filter(Boolean))];
  if (paths.length) {
    try {
      await (storage ?? getStorage()).delete(paths);
    } catch (error) {
      throw new AccountDeletionError('file-storage', error);
    }
  }

  await checked('files', tables.from('files').delete().eq('user_id', userId));
  if (existingTables.has('content_reports')) {
    await checked(
      'content-reports',
      tables.from('content_reports').delete().eq('reporter_id', userId),
    );
  }
  if (existingTables.has('share_tracking')) {
    await checked(
      'share-tracking-sender',
      tables.from('share_tracking').delete().eq('sender_id', userId),
    );
    if (profile?.email) {
      await checked(
        'share-tracking-recipient',
        tables.from('share_tracking').delete().eq('recipient_email', profile.email),
      );
    }
  }

  for (const table of OWNED_TABLES) {
    if (existingTables.has(table)) {
      await checked(table, tables.from(table).delete().eq('user_id', userId));
    }
  }

  if (existingTables.has('user_blocklist')) {
    await checked(
      'user-blocklist',
      tables.from('user_blocklist').delete()
        .or([['user_id', 'eq', userId], ['blocked_user_id', 'eq', userId]]),
    );
  }
  if (existingTables.has('spam_confirmations')) {
    await checked(
      'spam-confirmations',
      tables.from('spam_confirmations').delete()
        .or([['recipient_id', 'eq', userId], ['sender_id', 'eq', userId]]),
    );
  }
  await checked('profiles', tables.from('profiles').delete().eq('id', userId));

  let client;
  try {
    client = await authPool.connect();
  } catch (error) {
    throw new AccountDeletionError('authentication', error);
  }
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM "session" WHERE "userId" = $1', [authUserId]);
    await client.query('DELETE FROM "account" WHERE "userId" = $1', [authUserId]);
    for (const [table, column] of legacyTables) {
      await client.query(`DELETE FROM ${table} WHERE ${column}::text = $1`, [userId]);
    }
    await client.query('DELETE FROM "user" WHERE "id" = $1', [authUserId]);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* original error wins */ }
    throw new AccountDeletionError('authentication', error);
  } finally {
    client.release();
  }
}
