/**
 * The table helper resolves embedded relations from real foreign keys and
 * calls functions by their real parameter names. This checks, against the
 * migrated schema, that every embedded select and every function call the
 * server code makes can actually be resolved.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';
import { closePool, configureDatabase, db, query } from '../../db/index.js';

// [table, select] exactly as written in routes/, services/ and utils/.
const EMBEDDED_SELECTS = [
  ['files', '*, profiles!inner(email, name)'],
  ['model_assignments', '*, ai_models(*)'],
  ['model_assignments', 'feature, model_id, model:ai_models(id, provider, model_name, display_name, is_active, capabilities, cost_per_1k_tokens, api_endpoint, api_key_env_var, max_tokens, temperature)'],
  ['import_tracking', '*, profiles!import_tracking_sender_id_fkey(email, share_quiz_results)'],
  ['spam_confirmations', '*, profiles!spam_confirmations_sender_id_fkey(email, name)'],
  ['push_tokens', '*, profiles!inner(*)'],
  ['push_tokens', 'user_id, profiles!inner(*)'],
  ['moderation_queue', '*, user:profiles!user_id(email, full_name)'],
  ['flashcard_decks', 'id, name, file_id, file_name, created_at, last_reviewed, flashcards(id, next_due, ease_factor)'],
  ['quizzes', '*, quiz_attempts(score, completed_at)'],
  ['shareable_links', '*, profiles:user_id(full_name, avatar_url)'],
  ['content_reports', 'id, share_id, reason, details, status, created_at, shareable_links!inner(title, content_type, share_id)'],
  ['content_reports', '*, reporter:profiles!reporter_id(email, full_name), shareable_links!inner(title, content_type, share_id, user_id, owner:profiles!user_id(email, full_name))'],
  ['user_blocklist', '*, blocked_user:profiles!user_blocklist_blocked_user_id_fkey(id, email, full_name, avatar_url)'],
];

// function → parameter names passed by the code.
const FUNCTION_CALLS = {
  award_xp: ['p_user_id', 'p_amount', 'p_reason', 'p_source_type', 'p_source_id', 'p_metadata'],
  calculate_user_streak: ['p_user_id'],
  reserve_feature_usage: ['p_operation_id', 'p_user_id', 'p_feature', 'p_period', 'p_limit', 'p_today', 'p_week_start'],
  finalize_feature_usage: ['p_operation_id'],
  release_feature_usage: ['p_operation_id'],
  generate_share_id: [],
  get_chat_file_chunks: ['p_file_ids', 'p_chunk_limit'],
  get_conversation_messages: ['p_conversation_id', 'p_user_id', 'p_limit'],
  get_file_chunk_counts: ['p_file_ids'],
  get_moderation_stats: ['p_days'],
  get_share_report_count: ['p_share_id'],
  get_user_chat_sessions: ['p_user_id', 'p_limit', 'p_offset'],
  get_user_notification_stats: ['p_user_id'],
  get_user_quizzes: ['p_user_id'],
  get_user_stats: ['p_user_id'],
  get_viral_event_stats: ['p_days'],
  increment_share_import: ['p_share_id'],
  increment_share_view: ['p_share_id'],
  update_user_daily_stats: ['p_user_id'],
};

let database;

beforeAll(async () => {
  database = await createTestDatabase();
  await configureDatabase({ connectionString: database.url });
});

afterAll(async () => {
  await closePool();
  await database?.drop();
});

describe('embedded selects used by the server resolve against the migrated schema', () => {
  it.each(EMBEDDED_SELECTS)('%s: %s', async (table, select) => {
    const { data, error } = await db.from(table).select(select).limit(1);
    expect(error, error ? `${error.code}: ${error.message} ${error.details ?? ''}` : '').toBeNull();
    expect(Array.isArray(data)).toBe(true);
  });

  it('filters on the embedded profile of a push token (used for audience targeting)', async () => {
    const { error } = await db
      .from('push_tokens')
      .select('*, profiles!inner(*)')
      .eq('is_active', true)
      .gte('profiles.last_active_at', new Date().toISOString())
      .limit(1);
    expect(error, error ? `${error.code}: ${error.message}` : '').toBeNull();
  });
});

describe('functions called by the server exist with the parameter names the code passes', () => {
  it.each(Object.entries(FUNCTION_CALLS))('%s(%s)', async (name, args) => {
    const { rows } = await query(
      `SELECT COALESCE(p.proargnames, '{}'::text[]) AS names
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = $1`,
      [name],
    );
    expect(rows.length, `function ${name} is missing`).toBeGreaterThan(0);
    const matches = rows.some((row) => args.every((arg) => row.names.includes(arg)));
    expect(matches, `${name} has parameters ${JSON.stringify(rows.map((row) => row.names))}`).toBe(true);
  });

  it('simple calls return the shape callers expect', async () => {
    const shareId = await db.rpc('generate_share_id');
    expect(shareId.error).toBeNull();
    expect(typeof shareId.data).toBe('string');
    const reports = await db.rpc('get_share_report_count', { p_share_id: 'nope' });
    expect(reports.error).toBeNull();
  });
});
