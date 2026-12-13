/**
 * Every SQL function of the baseline, called against a real database. The
 * functions are created without body checks (a restored database may differ
 * in a column type), so calling each one here is what proves they work.
 */
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/pg.js';

let database;
let pool;

const q = async (text, params) => (await pool.query(text, params)).rows;
const one = async (text, params) => (await q(text, params))[0];

/** A user with a profile; returns the canonical id. */
async function createUser(label = 'user') {
  const email = `${label}-${crypto.randomBytes(4).toString('hex')}@example.com`;
  const { id } = await one('INSERT INTO "user" (name, email) VALUES ($1, $2) RETURNING id', [label, email]);
  await pool.query('INSERT INTO profiles (id, email) VALUES ($1, $2)', [id, email]);
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterAll(async () => { await database?.drop(); });

describe('experience points', () => {
  it('maps totals to the levels the apps show', async () => {
    const level = async (xp) => one('SELECT level, name FROM xp_level_for($1)', [xp]);
    expect(await level(0)).toEqual({ level: 1, name: 'Curious Learner' });
    expect(await level(199)).toEqual({ level: 1, name: 'Curious Learner' });
    expect(await level(200)).toEqual({ level: 2, name: 'Rising Star' });
    expect(await level(1500)).toEqual({ level: 5, name: 'Knowledge Seeker' });
    expect(await level(9999)).toEqual({ level: 9, name: 'Grandmaster' });
    expect(await level(250000)).toEqual({ level: 10, name: 'Legend' });
    expect(await level(-5)).toEqual({ level: 1, name: 'Curious Learner' });
  });

  it('adds XP, updates the profile and reports a level change', async () => {
    const user = await createUser('xp');
    const first = await one(`SELECT * FROM award_xp($1, 150, 'Completed quiz', 'quiz')`, [user]);
    expect(first).toEqual({ new_total_xp: 150, new_level: 1, new_level_name: 'Curious Learner', level_changed: false });
    const second = await one(`SELECT * FROM award_xp($1, 60, 'Daily login', 'login')`, [user]);
    expect(second).toEqual({ new_total_xp: 210, new_level: 2, new_level_name: 'Rising Star', level_changed: true });
    expect(await one('SELECT total_xp, current_level, level_name FROM profiles WHERE id = $1', [user]))
      .toEqual({ total_xp: 210, current_level: 2, level_name: 'Rising Star' });
    expect((await one('SELECT count(*)::int AS n FROM xp_transactions WHERE user_id = $1', [user])).n).toBe(2);
  });

  it('rewards one source once, whatever the id looks like, even when two requests race', async () => {
    const user = await createUser('xp-once');
    const award = (source) => pool.query(
      `SELECT * FROM award_xp(p_user_id => $1, p_amount => 40, p_reason => 'Daily login', p_source_type => 'daily_login',
                              p_source_id => $2, p_metadata => '{"k": 1}')`, [user, source]);
    const results = await Promise.all([award('2026-03-01'), award('2026-03-01'), award('2026-03-01')]);
    expect(results.map((r) => r.rows[0].new_total_xp)).toEqual([40, 40, 40]);
    await award('2026-03-02');
    const rows = await q('SELECT amount, source_id, metadata FROM xp_transactions WHERE user_id = $1 ORDER BY source_id', [user]);
    expect(rows).toEqual([
      { amount: 40, source_id: '2026-03-01', metadata: { k: 1 } },
      { amount: 40, source_id: '2026-03-02', metadata: { k: 1 } },
    ]);
    expect((await one('SELECT total_xp FROM profiles WHERE id = $1', [user])).total_xp).toBe(80);
  });

  it('never takes XP away and returns no row for an unknown user', async () => {
    const user = await createUser('xp-neg');
    expect((await one(`SELECT * FROM award_xp($1, -500, 'x', 'manual')`, [user])).new_total_xp).toBe(0);
    expect(await q(`SELECT * FROM award_xp($1, 10, 'x', 'manual')`, [crypto.randomUUID()])).toEqual([]);
  });
});

describe('streaks and statistics', () => {
  it('counts consecutive days, keeps yesterday\'s streak alive, and fills the daily statistics row', async () => {
    const user = await createUser('streak');
    expect((await one('SELECT calculate_user_streak($1) AS n', [user])).n).toBe(0);
    const session = (daysAgo, type, extra = {}) => pool.query(
      `INSERT INTO user_study_sessions (user_id, session_type, start_time, duration_minutes, score, questions_answered, correct_answers)
       VALUES ($1, $2, now() - make_interval(days => $3), $4, $5, $6, $7)`,
      [user, type, daysAgo, extra.minutes ?? 10, extra.score ?? null, extra.questions ?? 0, extra.correct ?? 0]);
    await session(1, 'quiz');
    await session(2, 'chat');
    await session(4, 'quiz');
    expect((await one('SELECT calculate_user_streak($1) AS n', [user])).n).toBe(2);
    await session(0, 'quiz', { minutes: 15, score: 80, questions: 5, correct: 4 });
    await session(0, 'flashcard', { minutes: 5, questions: 3, correct: 3 });
    expect((await one('SELECT calculate_user_streak($1) AS n', [user])).n).toBe(3);

    await pool.query('SELECT update_user_daily_stats($1)', [user]);
    await pool.query('SELECT update_user_daily_stats($1)', [user]);
    const stats = await q('SELECT * FROM user_stats_daily WHERE user_id = $1', [user]);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      total_quizzes: 1, total_flashcards: 1, total_chat_sessions: 0, total_study_minutes: 20,
      current_streak: 3, best_streak: 3, average_quiz_score: 80, total_questions_answered: 8, total_correct_answers: 7,
    });
  });

  it('summarises quizzes, chats and study time for the profile page', async () => {
    const user = await createUser('stats');
    const other = await createUser('stats-other');
    expect(await one('SELECT * FROM get_user_stats($1)', [user])).toEqual({
      total_quizzes: 0, total_questions: 0, correct_answers: 0, average_score: 0,
      weekly_sessions: 0, total_sessions: 0, weekly_quizzes: 0, study_hours: 0,
    });
    const { id: quiz } = await one(`INSERT INTO quizzes (user_id, title, question_count, tags) VALUES ($1, 'Cells', 10, '{biology,cells}') RETURNING id`, [user]);
    await pool.query(`INSERT INTO quizzes (user_id, title, created_at) VALUES ($1, 'Older', now() - interval '3 days')`, [user]);
    await pool.query(`INSERT INTO quizzes (user_id, title) VALUES ($1, 'Not mine')`, [other]);
    await pool.query(`INSERT INTO quiz_attempts (quiz_id, user_id, score, total_questions) VALUES ($1, $2, 80, 10), ($1, $2, 55.5, 10)`, [quiz, user]);
    await pool.query(`INSERT INTO quiz_attempts (quiz_id, user_id, score, total_questions, created_at) VALUES ($1, $2, 100, 4, now() - interval '30 days')`, [quiz, user]);
    await pool.query(`INSERT INTO quiz_attempts (quiz_id, user_id, score, total_questions) VALUES ($1, $2, 10, 10)`, [quiz, other]);
    const { id: chat } = await one(`INSERT INTO study_sessions (user_id, title) VALUES ($1, 'Chat') RETURNING id`, [user]);
    await pool.query(`INSERT INTO chat_conversations (user_id, session_id, role, content) VALUES ($1, $2, 'user', 'hi'), ($1, $2, 'assistant', 'hello')`, [user, chat]);
    await pool.query(`INSERT INTO user_study_sessions (user_id, session_type, duration_minutes) VALUES ($1, 'quiz', 45), ($1, 'chat', 45)`, [user]);

    expect(await one('SELECT * FROM get_user_stats($1)', [user])).toEqual({
      total_quizzes: 3, total_questions: 24, correct_answers: 18, average_score: 79,
      weekly_sessions: 1, total_sessions: 1, weekly_quizzes: 2, study_hours: 1.5,
    });

    const quizzes = await q('SELECT * FROM get_user_quizzes($1)', [user]);
    expect(quizzes.map((row) => row.title)).toEqual(['Cells', 'Older']);
    expect(quizzes[0]).toMatchObject({ id: quiz, question_count: 10, tags: ['biology', 'cells'], attempts: 3, best_score: 100 });
    expect(quizzes[0].last_attempt).toBeInstanceOf(Date);
    expect(quizzes[1]).toMatchObject({ attempts: 0, best_score: null, last_attempt: null });
  });
});

describe('chat', () => {
  it('lists conversations with their last message, and messages newest first for the owner only', async () => {
    const user = await createUser('chat');
    const other = await createUser('chat-other');
    const { id: older } = await one(`INSERT INTO study_sessions (user_id, title, subject, created_at) VALUES ($1, 'Older', 'Maths', now() - interval '2 hours') RETURNING id`, [user]);
    const { id: newer } = await one(`INSERT INTO study_sessions (user_id, title) VALUES ($1, 'Newer') RETURNING id`, [user]);
    await pool.query(`INSERT INTO study_sessions (user_id, title) VALUES ($1, 'Theirs')`, [other]);
    for (const [index, content] of ['one', 'two', 'three'].entries()) {
      await pool.query(
        `INSERT INTO chat_conversations (user_id, session_id, message_id, role, content, created_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(mins => $6))`,
        [user, older, `client-msg-${index}`, index % 2 ? 'assistant' : 'user', content, 30 - index]);
    }

    const sessions = await q('SELECT * FROM get_user_chat_sessions($1)', [user]);
    expect(sessions.map((s) => s.title)).toEqual(['Newer', 'Older']);
    expect(sessions[1]).toMatchObject({ id: older, subject: 'Maths', last_message: 'three', message_count: 3 });
    expect(sessions[0]).toMatchObject({ id: newer, subject: 'General', last_message: null, message_count: 0 });
    expect(await q('SELECT title FROM get_user_chat_sessions($1, 1, 1)', [user])).toEqual([{ title: 'Older' }]);

    const messages = await q('SELECT role, content FROM get_conversation_messages($1, $2, 2)', [older, user]);
    expect(messages).toEqual([{ role: 'user', content: 'three' }, { role: 'assistant', content: 'two' }]);
    expect(await q('SELECT * FROM get_conversation_messages($1, $2)', [older, other])).toEqual([]);
  });

  it('returns the first chunks of each file, optionally only for files the user owns', async () => {
    const user = await createUser('chunks');
    const other = await createUser('chunks-other');
    const file = async (owner, name, chunks) => {
      const { id } = await one('INSERT INTO files (user_id, name) VALUES ($1, $2) RETURNING id', [owner, name]);
      for (let index = 0; index < chunks; index += 1) {
        await pool.query('INSERT INTO file_chunks (file_id, chunk_index, content) VALUES ($1, $2, $3)', [id, index, `${name} #${index}`]);
      }
      return id;
    };
    const mine = await file(user, 'mine.pdf', 3);
    const empty = await file(user, 'empty.pdf', 0);
    const theirs = await file(other, 'theirs.pdf', 2);

    const all = await q('SELECT * FROM get_chat_file_chunks($1::uuid[], 2) ORDER BY file_name', [[mine, empty, theirs]]);
    expect(all.map((row) => row.file_name)).toEqual(['empty.pdf', 'mine.pdf', 'theirs.pdf']);
    expect(all[0].chunks).toEqual([]);
    expect(all[1]).toMatchObject({ file_id: mine, chunks: [{ index: 0, content: 'mine.pdf #0' }, { index: 1, content: 'mine.pdf #1' }] });

    const owned = await q('SELECT file_name FROM get_chat_file_chunks(p_file_ids => $1::uuid[], p_user_id => $2) ORDER BY 1', [[mine, empty, theirs], user]);
    expect(owned).toEqual([{ file_name: 'empty.pdf' }, { file_name: 'mine.pdf' }]);

    const counts = await q('SELECT * FROM get_file_chunk_counts($1::uuid[]) ORDER BY chunk_count', [[mine, empty, theirs]]);
    expect(counts).toEqual([{ file_id: theirs, chunk_count: 2 }, { file_id: mine, chunk_count: 3 }]);
  });
});

describe('settings, sharing and moderation', () => {
  it('reads an application setting as JSON', async () => {
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('max_file_size', '{"limit_mb": 25, "max_allowed_mb": 50}')`);
    expect((await one(`SELECT get_app_setting('max_file_size') AS v`)).v).toEqual({ limit_mb: 25, max_allowed_mb: 50 });
    expect((await one(`SELECT get_app_setting('missing') AS v`)).v).toBeNull();
  });

  it('creates share ids, counts views, imports and reports', async () => {
    const owner = await createUser('share');
    const ids = (await q('SELECT generate_share_id() AS id FROM generate_series(1, 200)')).map((row) => row.id);
    expect(ids.every((id) => /^[0-9A-Za-z]{10}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(200);

    const share = ids[0];
    await pool.query(`INSERT INTO shareable_links (share_id, user_id, content_type, content_id, title) VALUES ($1, $2, 'quiz', 'quiz-1', 'Shared')`, [share, owner]);
    await pool.query('SELECT increment_share_view($1)', [share]);
    await pool.query('SELECT increment_share_view($1)', [share]);
    await pool.query('SELECT increment_share_import($1)', [share]);
    await pool.query(`SELECT increment_share_view('no-such-id')`);
    expect(await one('SELECT view_count, import_count, last_viewed_at IS NOT NULL AS viewed, last_imported_at IS NOT NULL AS imported FROM shareable_links WHERE share_id = $1', [share]))
      .toEqual({ view_count: 2, import_count: 1, viewed: true, imported: true });

    const [a, b] = [await createUser('reporter'), await createUser('reporter')];
    await pool.query(
      `INSERT INTO content_reports (share_id, reporter_id, reason, status)
       VALUES ($1, $2, 'spam', 'pending'), ($1, $2, 'spam', 'pending'), ($1, $3, 'abuse', 'resolved'), ($1, $4, 'spam', 'dismissed')`,
      [share, a, b, owner]);
    expect((await one('SELECT get_share_report_count($1) AS n', [share])).n).toBe(2);
    expect((await one(`SELECT get_share_report_count('no-such-id') AS n`)).n).toBe(0);
    expect(await one('SELECT report_count, unique_reporters FROM share_report_counts WHERE share_id = $1', [share]))
      .toEqual({ report_count: 4, unique_reporters: 3 });

    await pool.query(
      `INSERT INTO share_events (share_id, user_id, event_type, session_id) VALUES ($1, $2, 'view', NULL), ($1, $2, 'view', NULL), ($1, NULL, 'preview', 'anon-1'), ($1, NULL, 'import', 'anon-2')`,
      [share, a]);
    expect(await one('SELECT view_count, unique_views, import_count, conversion_rate FROM share_analytics WHERE share_id = $1', [share]))
      .toEqual({ view_count: 2, unique_views: 2, import_count: 1, conversion_rate: 50 });
  });

  it('summarises the moderation queue and viral events', async () => {
    await pool.query(
      `INSERT INTO moderation_queue (content_type, content_id, status, severity, created_at) VALUES
        ('quiz', 'a', 'pending', 'high', now()), ('quiz', 'b', 'flagged', 'medium', now()),
        ('quiz', 'c', 'approved', 'low', now()), ('quiz', 'd', 'pending', 'high', now() - interval '30 days')`);
    expect(await one('SELECT * FROM get_moderation_stats(7)')).toEqual({
      total_items: 3, pending_items: 1, flagged_items: 1, reviewed_items: 1, high_severity: 1, medium_severity: 1, low_severity: 1,
    });
    expect((await one('SELECT total_items FROM get_moderation_stats(p_days => 90)')).total_items).toBe(4);

    expect(await one('SELECT * FROM get_viral_event_stats(30)')).toEqual({
      total_events: 0, active_events: 0, avg_duration_minutes: 0, max_duration_minutes: 0, events_by_hour: {},
    });
    await pool.query(
      `INSERT INTO viral_events (event_type, started_at, ended_at) VALUES
        ('spike', date_trunc('hour', now()) - interval '1 day', date_trunc('hour', now()) - interval '1 day' + interval '30 minutes'),
        ('spike', date_trunc('hour', now()) - interval '2 days', NULL)`);
    const viral = await one('SELECT * FROM get_viral_event_stats(30)');
    expect(viral).toMatchObject({ total_events: 2, active_events: 1, avg_duration_minutes: 30, max_duration_minutes: 30 });
    expect(Object.values(viral.events_by_hour).reduce((sum, n) => sum + n, 0)).toBe(2);
  });

  it('summarises a user\'s notifications', async () => {
    const user = await createUser('notify');
    expect(await one('SELECT * FROM get_user_notification_stats($1)', [user]))
      .toEqual({ total_sent: 0, total_opened: 0, open_rate: 0, last_notification_at: null });
    await pool.query(
      `INSERT INTO notification_history (user_id, title, status, read) VALUES ($1, 'a', 'sent', true), ($1, 'b', 'sent', false), ($1, 'c', 'sent', false), ($1, 'd', 'failed', false)`,
      [user]);
    const stats = await one('SELECT * FROM get_user_notification_stats($1)', [user]);
    expect(stats).toMatchObject({ total_sent: 3, total_opened: 1, open_rate: 33.3 });
    expect(stats.last_notification_at).toBeInstanceOf(Date);
  });
});

describe('usage metering', () => {
  const TODAY = '2026-09-15';
  const WEEK = '2026-09-14';
  const reserve = (client, operation, user, { feature = 'quiz', period = 'daily', limit = 3 } = {}) => client.query(
    'SELECT * FROM reserve_feature_usage($1, $2, $3, $4, $5, $6, $7)', [operation, user, feature, period, limit, TODAY, WEEK]);

  it('admits exactly one of two connections competing for the last slot', async () => {
    const user = await createUser('usage-race');
    await pool.query(`UPDATE profiles SET daily_feature_usage = '{"quiz": 2}', last_request_date = $2 WHERE id = $1`, [user, TODAY]);
    const [first, second] = [await pool.connect(), await pool.connect()];
    try {
      const results = await Promise.all([reserve(first, crypto.randomUUID(), user), reserve(second, crypto.randomUUID(), user)]);
      expect(results.filter(({ rows }) => rows[0].allowed)).toHaveLength(1);
      expect(results.find(({ rows }) => !rows[0].allowed).rows[0].current_usage).toBe(3);
    } finally {
      first.release();
      second.release();
    }
    expect((await one(`SELECT count(*)::int AS n FROM feature_usage_reservations WHERE user_id = $1 AND status = 'pending'`, [user])).n).toBe(1);
  });

  it('counts a finished operation once and gives a failed one back', async () => {
    const user = await createUser('usage');
    const [done, failed] = [crypto.randomUUID(), crypto.randomUUID()];
    expect((await reserve(pool, done, user, { limit: 2 })).rows[0]).toEqual({ allowed: true, current_usage: 1 });
    // the same operation again is harmless
    expect((await reserve(pool, done, user, { limit: 2 })).rows[0].allowed).toBe(true);
    expect((await reserve(pool, failed, user, { limit: 2 })).rows[0]).toEqual({ allowed: true, current_usage: 2 });
    expect((await reserve(pool, crypto.randomUUID(), user, { limit: 2 })).rows[0]).toEqual({ allowed: false, current_usage: 2 });

    expect((await one('SELECT finalize_feature_usage($1) AS ok', [done])).ok).toBe(true);
    expect((await one('SELECT finalize_feature_usage($1) AS ok', [done])).ok).toBe(true);
    expect((await one('SELECT release_feature_usage($1) AS ok', [failed])).ok).toBe(true);
    expect((await one('SELECT release_feature_usage($1) AS ok', [failed])).ok).toBe(true);
    expect((await one('SELECT finalize_feature_usage($1) AS ok', [failed])).ok).toBe(false);
    expect((await one('SELECT finalize_feature_usage($1) AS ok', [crypto.randomUUID()])).ok).toBe(false);

    const profile = await one(
      `SELECT daily_feature_usage, to_char(last_request_date, 'YYYY-MM-DD') AS day, daily_ai_requests, total_ai_requests FROM profiles WHERE id = $1`, [user]);
    expect(profile).toEqual({ daily_feature_usage: { quiz: 1 }, day: TODAY, daily_ai_requests: 1, total_ai_requests: 1 });
    // the released unit is free again
    expect((await reserve(pool, crypto.randomUUID(), user, { limit: 2 })).rows[0]).toEqual({ allowed: true, current_usage: 2 });
  });

  it('treats -1 as unlimited, 0 as blocked, and an unknown user as not allowed', async () => {
    const user = await createUser('usage-limits');
    expect((await reserve(pool, crypto.randomUUID(), user, { limit: -1 })).rows[0].allowed).toBe(true);
    expect((await reserve(pool, crypto.randomUUID(), user, { limit: 0, feature: 'chat' })).rows[0].allowed).toBe(false);
    expect((await reserve(pool, crypto.randomUUID(), crypto.randomUUID())).rows[0]).toEqual({ allowed: false, current_usage: 0 });
    const weekly = crypto.randomUUID();
    expect((await reserve(pool, weekly, user, { period: 'weekly', feature: 'podcast', limit: 1 })).rows[0].allowed).toBe(true);
    expect((await one('SELECT finalize_feature_usage($1) AS ok', [weekly])).ok).toBe(true);
    expect((await one(`SELECT weekly_feature_usage, to_char(week_start_date, 'YYYY-MM-DD') AS week FROM profiles WHERE id = $1`, [user])))
      .toEqual({ weekly_feature_usage: { podcast: 1 }, week: WEEK });
    const lifetime = crypto.randomUUID();
    expect((await reserve(pool, lifetime, user, { period: 'lifetime', feature: 'export', limit: 1 })).rows[0].allowed).toBe(true);
    expect((await one('SELECT finalize_feature_usage($1) AS ok', [lifetime])).ok).toBe(true);
    expect((await reserve(pool, crypto.randomUUID(), user, { period: 'lifetime', feature: 'export', limit: 1 })).rows[0].allowed).toBe(false);
  });

  it('checks and counts in one step for callers that still do that', async () => {
    const user = await createUser('usage-legacy');
    const check = async (period, limit) => one(
      `SELECT * FROM check_and_increment_usage($1, 'quiz', $2, $3, $4, $5)`, [user, period, limit, TODAY, WEEK]);
    expect(await check('daily', 2)).toEqual({ allowed: true, current_usage: 0 });
    expect(await check('daily', 2)).toEqual({ allowed: true, current_usage: 1 });
    expect(await check('daily', 2)).toEqual({ allowed: false, current_usage: 2 });
    expect(await check('weekly', 5)).toEqual({ allowed: true, current_usage: 0 });
    expect(await check('lifetime', 0)).toEqual({ allowed: false, current_usage: 0 });
    expect((await one('SELECT daily_feature_usage, weekly_feature_usage FROM profiles WHERE id = $1', [user])))
      .toEqual({ daily_feature_usage: { quiz: 3 }, weekly_feature_usage: { quiz: 1 } });
  });
});

describe('completing a flashcard session', () => {
  const START = '2026-09-15T12:00:00Z';
  const END = '2026-09-15T12:03:00Z';

  async function deckWithCards(user, cards = 2) {
    const { id: deck } = await one(`INSERT INTO flashcard_decks (user_id, name) VALUES ($1, 'Deck') RETURNING id`, [user]);
    const ids = [];
    for (let n = 0; n < cards; n += 1) {
      ids.push((await one(`INSERT INTO flashcards (deck_id, question, answer) VALUES ($1, 'q', 'a') RETURNING id`, [deck])).id);
    }
    return { deck, cards: ids };
  }
  const complete = (client, user, deck, cards, completionId, correct = 1) => client.query(
    `SELECT * FROM complete_flashcard_session($1, $2, $3::uuid[], $4, $5, $6, $7, '{"note": "x"}')`,
    [user, deck, cards, correct, START, END, completionId]);
  const effects = async (user) => one(
    `SELECT (SELECT count(*)::int FROM user_study_sessions WHERE user_id = $1) AS sessions,
            (SELECT count(*)::int FROM user_recent_activities WHERE user_id = $1) AS activities,
            (SELECT COALESCE(sum(flashcards_reviewed), 0)::int FROM user_daily_goals WHERE user_id = $1) AS reviewed,
            (SELECT count(*)::int FROM xp_transactions WHERE user_id = $1) AS awards,
            (SELECT total_xp FROM profiles WHERE id = $1) AS xp`, [user]);

  it('records everything once when the same completion arrives twice at the same time', async () => {
    const user = await createUser('cards');
    const { deck, cards } = await deckWithCards(user, 2);
    const [first, second] = [await pool.connect(), await pool.connect()];
    let attempts;
    try {
      attempts = await Promise.all([complete(first, user, deck, cards, 'same-completion'), complete(second, user, deck, cards, 'same-completion')]);
    } finally {
      first.release();
      second.release();
    }
    const fresh = attempts.filter((result) => result.rows[0].duplicate === false);
    const repeats = attempts.filter((result) => result.rows[0].duplicate === true);
    expect(fresh).toHaveLength(1);
    expect(repeats).toHaveLength(1);
    expect(fresh[0].rows[0].points_earned).toBe(5);
    expect(repeats[0].rows[0]).toEqual({ duplicate: true, session_id: fresh[0].rows[0].session_id, points_earned: 0 });

    expect(await effects(user)).toEqual({ sessions: 1, activities: 1, reviewed: 2, awards: 1, xp: 5 });
    const session = await one('SELECT session_type, content_id, duration_minutes, score, questions_answered, correct_answers, metadata FROM user_study_sessions WHERE user_id = $1', [user]);
    expect(session).toMatchObject({ session_type: 'flashcard', content_id: deck, duration_minutes: 3, score: 50, questions_answered: 2, correct_answers: 1 });
    expect(session.metadata).toMatchObject({ completionId: 'same-completion', cardsReviewed: cards, sessionData: { note: 'x' } });
    expect((await one('SELECT last_reviewed FROM flashcard_decks WHERE id = $1', [deck])).last_reviewed.toISOString()).toBe('2026-09-15T12:03:00.000Z');
    expect(await one('SELECT total_flashcards FROM user_stats_daily WHERE user_id = $1', [user])).toBeDefined();
  });

  it('refuses invalid input, foreign decks and cards from another deck without recording anything', async () => {
    const user = await createUser('cards-invalid');
    const stranger = await createUser('cards-stranger');
    const { deck, cards } = await deckWithCards(user, 1);
    const elsewhere = await deckWithCards(user, 1);
    await expect(complete(pool, user, deck, [], 'c1', 0)).rejects.toMatchObject({ code: '22023' });
    await expect(complete(pool, user, deck, cards, 'c2', 5)).rejects.toMatchObject({ code: '22023' });
    await expect(complete(pool, user, deck, cards, '', 1)).rejects.toMatchObject({ code: '22023' });
    await expect(complete(pool, user, deck, elsewhere.cards, 'c3', 1)).rejects.toMatchObject({ code: '22023' });
    await expect(complete(pool, stranger, deck, cards, 'c4', 1)).rejects.toMatchObject({ code: 'P0002' });
    await expect(complete(pool, user, crypto.randomUUID(), cards, 'c5', 1)).rejects.toMatchObject({ code: 'P0002' });
    expect(await effects(user)).toEqual({ sessions: 0, activities: 0, reviewed: 0, awards: 0, xp: 0 });
  });

  it('keeps nothing when one of its steps fails', async () => {
    const user = await createUser('cards-rollback');
    const { deck, cards } = await deckWithCards(user, 1);
    await complete(pool, user, deck, cards, 'kept');
    const before = await effects(user);
    await pool.query('UPDATE flashcard_decks SET last_reviewed = NULL WHERE id = $1', [deck]);

    // Make the last step (the XP award) fail for this user only.
    await pool.query(`ALTER TABLE xp_transactions ADD CONSTRAINT test_xp_fault CHECK (user_id <> '${user}' OR amount < 0) NOT VALID`);
    try {
      await expect(complete(pool, user, deck, cards, 'lost')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await pool.query('ALTER TABLE xp_transactions DROP CONSTRAINT test_xp_fault');
    }
    expect(await effects(user)).toEqual(before);
    expect((await one('SELECT last_reviewed FROM flashcard_decks WHERE id = $1', [deck])).last_reviewed).toBeNull();
    // and the same completion can be retried afterwards
    expect((await complete(pool, user, deck, cards, 'lost')).rows[0].duplicate).toBe(false);
  });
});
