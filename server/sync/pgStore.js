/**
 * PostgreSQL sync store.
 *
 * The same store interface as `memoryStore.js` (see `engine.js`), on the
 * tables of migration 0003. It decides nothing: it loads the rows an
 * operation touches (locked, so the older REST endpoints cannot change them
 * underneath) and applies the writes the merge core asked for. Versions,
 * tombstones and `updated_at` are produced by the row triggers, exactly as
 * they are for writers that never heard of sync.
 */
import { query as poolQuery, withTransaction as poolTransaction } from '../db/index.js';
import { normalizeData, sectionOf } from './mergeCore.js';
import { parseHistoryId } from './engine.js';

const TABLES = {
  deck: {
    table: 'flashcard_decks',
    dataFn: 'sync_deck_data',
    columns: {
      name: 'name',
      category: 'category',
      tags: 'tags',
      language: 'language',
      fileId: 'file_id',
      fileName: 'file_name',
      createdAt: 'created_at',
      lastReviewed: 'last_reviewed',
    },
  },
  card: {
    table: 'flashcards',
    dataFn: 'sync_card_data',
    columns: {
      deckId: 'deck_id',
      question: 'question',
      answer: 'answer',
      citation: 'citation',
      position: 'position',
      easeFactor: 'ease_factor',
      interval: 'interval',
      repetitions: 'repetitions',
      nextDue: 'next_due',
      lastReviewed: 'last_reviewed',
      createdAt: 'created_at',
    },
  },
  quiz: {
    table: 'quizzes',
    dataFn: 'sync_quiz_data',
    columns: {
      title: 'title',
      description: 'description',
      questions: 'questions',
      tags: 'tags',
      category: 'category',
      difficulty: 'difficulty',
      sourceType: 'source_type',
      createdAt: 'created_at',
    },
  },
};

const EMPTY_STATS = { attempts: 0, bestScore: null, lastAttempt: null };
// Deadlock / serialization failure: the transaction did nothing; run it again.
const RETRYABLE = new Set(['40P01', '40001']);
const MAX_ATTEMPTS = 4;

const quote = (name) => `"${name}"`;

/** Field values → `{ column: value }`, for jsonb_populate_record to convert to the column types. */
function toColumns(entity, fields) {
  const { columns } = TABLES[entity];
  const out = {};
  for (const [field, value] of Object.entries(fields)) {
    if (columns[field]) out[columns[field]] = value;
  }
  if (entity === 'quiz' && Array.isArray(fields.questions)) out.question_count = fields.questions.length;
  return out;
}

/** What the database returned for an item → the item as the merge core and the wire see it. */
function toData(entity, raw) {
  const data = normalizeData(entity, raw);
  if (entity === 'quiz') {
    const stats = raw && raw.stats ? raw.stats : EMPTY_STATS;
    data.stats = {
      attempts: Number(stats.attempts) || 0,
      bestScore: stats.bestScore === null || stats.bestScore === undefined ? null : Number(stats.bestScore),
      lastAttempt: stats.lastAttempt ?? null,
    };
  }
  return data;
}

const toConflict = (row) => ({
  id: row.id,
  entity: row.entity,
  entityId: row.entity_id,
  deckId: row.deck_id,
  reason: row.reason,
  status: row.status,
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
  resolution: row.resolution,
  current: row.current,
  candidates: row.candidates,
});

const CONFLICT_COLUMNS = `id, entity, entity_id, deck_id, reason, status, resolution, "current", candidates,
  sync_ts(created_at) AS created_at, sync_ts(resolved_at) AS resolved_at`;

/** The reads and writes of one user on one connection (`run` is that connection's query function). */
function makeTx(run, userId) {
  async function getEntity(entity, id, { lock = true } = {}) {
    const { table, dataFn } = TABLES[entity];
    const live = await run(
      `SELECT t.sync_version AS version, ${dataFn}(t) AS data FROM ${table} t
       WHERE t.id = $1 AND t.user_id = $2${lock ? ' FOR UPDATE OF t' : ''}`,
      [id, userId],
    );
    if (live.rows[0]) {
      return { entity, id, status: 'live', data: toData(entity, live.rows[0].data), version: Number(live.rows[0].version) };
    }
    // A row under this id that is not this user's: say nothing about it.
    const taken = await run(`SELECT 1 FROM ${table} WHERE id = $1`, [id]);
    if (taken.rows[0]) return { entity, id, status: 'foreign', data: null };

    const trashed = await run(
      `SELECT user_id, sync_version, data, deleted_by_device, deleted_by_label, sync_ts(deleted_at) AS deleted_at, with_deck
       FROM sync_trash WHERE entity = $1 AND id = $2`,
      [entity, id],
    );
    const mine = trashed.rows.find((row) => row.user_id === userId);
    if (mine) {
      return {
        entity,
        id,
        status: 'trash',
        data: toData(entity, mine.data),
        version: Number(mine.sync_version),
        trash: {
          deletedByDevice: mine.deleted_by_device,
          deletedByLabel: mine.deleted_by_label,
          deletedAt: mine.deleted_at,
          withDeck: mine.with_deck,
        },
      };
    }
    if (trashed.rows.length > 0) return { entity, id, status: 'foreign', data: null };
    return { entity, id, status: 'missing', data: null };
  }

  async function changeOf(entity, id) {
    const { table, dataFn } = TABLES[entity];
    const live = await run(
      `SELECT t.sync_version AS version, ${dataFn}(t) AS data FROM ${table} t WHERE t.id = $1 AND t.user_id = $2`,
      [id, userId],
    );
    if (live.rows[0]) {
      return { entity, id, version: Number(live.rows[0].version), deleted: false, data: toData(entity, live.rows[0].data) };
    }
    const trashed = await run(
      'SELECT sync_version AS version, data FROM sync_trash WHERE user_id = $1 AND entity = $2 AND id = $3',
      [userId, entity, id],
    );
    if (trashed.rows[0]) {
      return { entity, id, version: Number(trashed.rows[0].version), deleted: true, data: toData(entity, trashed.rows[0].data) };
    }
    return null;
  }

  async function apply(write) {
    switch (write.type) {
      case 'insert': {
        const { table } = TABLES[write.entity];
        const row = { id: write.id, ...toColumns(write.entity, write.data) };
        // A card's owner is taken from its deck by the trigger.
        if (write.entity !== 'card') row.user_id = userId;
        const columns = Object.keys(row).map(quote);
        await run(
          `INSERT INTO ${table} (${columns.join(', ')})
           SELECT ${columns.map((column) => `r.${column}`).join(', ')}
           FROM jsonb_populate_record(NULL::${table}, $1::jsonb) r`,
          [JSON.stringify(row)],
        );
        return changeOf(write.entity, write.id);
      }
      case 'update': {
        const { table } = TABLES[write.entity];
        const row = toColumns(write.entity, write.set);
        const columns = Object.keys(row).map(quote);
        if (columns.length > 0) {
          await run(
            `UPDATE ${table} t SET ${columns.map((column) => `${column} = r.${column}`).join(', ')}
             FROM jsonb_populate_record(NULL::${table}, $1::jsonb) r
             WHERE t.id = $2 AND t.user_id = $3`,
            [JSON.stringify(row), write.id, userId],
          );
        }
        return changeOf(write.entity, write.id);
      }
      case 'trash': {
        const { table } = TABLES[write.entity];
        await run("SELECT set_config('brainlift.sync_with_deck', $1, true)", [write.withDeck ? '1' : '']);
        await run(`DELETE FROM ${table} WHERE id = $1 AND user_id = $2`, [write.id, userId]);
        return changeOf(write.entity, write.id);
      }
      case 'restore':
        await run('SELECT sync_untrash($1, $2, $3)', [userId, write.entity, write.id]);
        return changeOf(write.entity, write.id);
      case 'updateTrash':
        // Both copies: `data` is what a pull shows, `snapshot` is what comes back on restore.
        await run(
          `UPDATE sync_trash SET data = data || $4::jsonb, snapshot = snapshot || $5::jsonb
           WHERE user_id = $1 AND entity = $2 AND id = $3`,
          [userId, write.entity, write.id, JSON.stringify(write.set), JSON.stringify(toColumns(write.entity, write.set))],
        );
        return null;
      case 'conflict': {
        const row = write.conflict;
        await run(
          `INSERT INTO sync_conflicts
             (user_id, id, entity, entity_id, deck_id, reason, status, "current", candidates, resolution, created_at, resolved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)
           ON CONFLICT (user_id, id) DO UPDATE SET
             deck_id = EXCLUDED.deck_id, reason = EXCLUDED.reason, status = EXCLUDED.status, "current" = EXCLUDED."current",
             candidates = EXCLUDED.candidates, resolution = EXCLUDED.resolution, resolved_at = EXCLUDED.resolved_at`,
          [
            userId, row.id, row.entity, row.entityId, row.deckId ?? null, row.reason, row.status,
            JSON.stringify(row.current), JSON.stringify(row.candidates), row.resolution ?? null, row.createdAt, row.resolvedAt ?? null,
          ],
        );
        return null;
      }
      case 'history': {
        const entry = write.entry;
        await run(
          `INSERT INTO sync_history (user_id, id, entity, entity_id, reason, device_id, device_label, data, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
           ON CONFLICT (user_id, id) DO NOTHING`,
          [
            userId, entry.id, entry.entity, entry.entityId, entry.reason,
            entry.deviceId ?? null, entry.deviceLabel ?? null, JSON.stringify(entry.data), entry.at,
          ],
        );
        return null;
      }
      case 'reviewLog': {
        const entry = write.entry;
        await run(
          `INSERT INTO flashcard_review_log (user_id, id, card_id, deck_id, quality, reviewed_at, schedule, device_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
           ON CONFLICT (user_id, id) DO NOTHING`,
          [
            userId, entry.id, entry.cardId, entry.deckId ?? null, entry.quality, entry.reviewedAt,
            JSON.stringify(entry.schedule), entry.deviceId ?? null,
          ],
        );
        return null;
      }
      default:
        throw new Error(`unknown write ${write.type}`);
    }
  }

  return {
    getEntity,
    changeOf,
    apply,

    async getOpResult(opId) {
      const { rows } = await run('SELECT result FROM sync_ops WHERE user_id = $1 AND op_id = $2', [userId, opId]);
      return rows[0] ? rows[0].result : null;
    },
    async saveOpResult(opId, stored) {
      await run('INSERT INTO sync_ops (user_id, op_id, result) VALUES ($1, $2, $3::jsonb)', [userId, opId, JSON.stringify(stored)]);
    },

    async getOpenConflict(entity, id) {
      const { rows } = await run(
        `SELECT ${CONFLICT_COLUMNS} FROM sync_conflicts
         WHERE user_id = $1 AND entity = $2 AND entity_id = $3 AND status = 'open' FOR UPDATE`,
        [userId, entity, id],
      );
      return rows[0] ? toConflict(rows[0]) : null;
    },
    async getConflict(id) {
      const { rows } = await run(
        `SELECT ${CONFLICT_COLUMNS} FROM sync_conflicts WHERE user_id = $1 AND id = $2 FOR UPDATE`,
        [userId, id],
      );
      return rows[0] ? toConflict(rows[0]) : null;
    },
    async listOpenConflicts() {
      const { rows } = await run(
        `SELECT ${CONFLICT_COLUMNS} FROM sync_conflicts WHERE user_id = $1 AND status = 'open'`,
        [userId],
      );
      return rows.map(toConflict);
    },

    async getDeckCards(deckId) {
      const live = await run(
        `SELECT f.id, sync_card_data(f) AS data FROM flashcards f
         WHERE f.deck_id = $1 AND f.user_id = $2 ORDER BY f.position, f.id FOR UPDATE OF f`,
        [deckId, userId],
      );
      const trashed = await run(
        `SELECT id, data FROM sync_trash
         WHERE user_id = $1 AND entity = 'card' AND parent_id = $2 AND with_deck
         ORDER BY (data->>'position')::double precision, id`,
        [userId, deckId],
      );
      const shape = (row) => ({ id: row.id, data: toData('card', row.data) });
      return { live: live.rows.map(shape), trashedWithDeck: trashed.rows.map(shape) };
    },
    async countCardConflicts(deckId) {
      const { rows } = await run(
        `SELECT count(*)::int AS open FROM sync_conflicts c
         JOIN flashcards f ON f.id = c.entity_id
         WHERE c.user_id = $1 AND c.status = 'open' AND c.entity = 'card' AND f.deck_id = $2`,
        [userId, deckId],
      );
      return rows[0].open;
    },
    async getPositions(deckId, after) {
      const { rows } = await run(
        `SELECT max(position) AS max, min(position) FILTER (WHERE position > $3::double precision) AS next
         FROM flashcards WHERE deck_id = $1 AND user_id = $2`,
        [deckId, userId, after ?? null],
      );
      return { max: rows[0].max, next: rows[0].next };
    },
    async fileOwned(fileId) {
      const { rows } = await run('SELECT 1 FROM files WHERE id = $1 AND user_id = $2', [fileId, userId]);
      return rows.length > 0;
    },

    // The attempt row was written by the quiz-attempt service, and the trigger
    // on quiz_attempts has already given the quiz its new version.
    noteQuizAttempt: ({ quizId }) => changeOf('quiz', quizId),

    async getHistoryEntry(historyId) {
      const parsed = parseHistoryId(historyId);
      if (!parsed) return null;
      if (parsed.source === 'trash') {
        const { rows } = await run(
          'SELECT entity, id, data FROM sync_trash WHERE user_id = $1 AND entity = $2 AND id = $3',
          [userId, parsed.entity, parsed.entityId],
        );
        return rows[0]
          ? { id: historyId, source: 'trash', entity: rows[0].entity, entityId: rows[0].id, data: toData(rows[0].entity, rows[0].data) }
          : null;
      }
      const { rows } = await run(
        'SELECT id, entity, entity_id, data FROM sync_history WHERE user_id = $1 AND id = $2',
        [userId, parsed.id],
      );
      return rows[0]
        ? { id: rows[0].id, source: 'history', entity: rows[0].entity, entityId: rows[0].entity_id, data: rows[0].data }
        : null;
    },
  };
}

/**
 * @param {object} [options]
 * @param {(text: string, params?: unknown[]) => Promise<{ rows: object[] }>} [options.query]
 * @param {(fn: (client: { query: Function }) => Promise<unknown>) => Promise<unknown>} [options.withTransaction]
 *        both default to the server's shared pool
 */
export function createPgStore({ query = poolQuery, withTransaction = poolTransaction } = {}) {
  async function retrying(fn) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS || !error || !RETRYABLE.has(error.code)) throw error;
      }
    }
  }

  return {
    /**
     * One transaction, one user at a time: the advisory lock makes two pushes
     * for the same account (two devices, or one device retrying while its
     * first request is still running) wait for each other.
     */
    transaction(userId, device, fn) {
      return retrying(() => withTransaction(async (client) => {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtextextended($1, 0)),
                  set_config('brainlift.sync_device', $2, true),
                  set_config('brainlift.sync_label', $3, true)`,
          [`brainlift.sync:${userId}`, device?.deviceId ?? '', device?.deviceLabel ?? ''],
        );
        return fn(makeTx((text, params) => client.query(text, params), userId));
      }));
    },

    /** The database refused the data itself (class 22: bad value; class 23: constraint). Retrying cannot help. */
    isPermanentError(error) {
      return Boolean(error) && typeof error.code === 'string' && /^(22|23)/.test(error.code);
    },

    pull(userId, cursor, limit) {
      // One snapshot for the page and the conflicts that go with it.
      return retrying(() => withTransaction(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const tx = makeTx((text, params) => client.query(text, params), userId);
        const { rows } = await client.query(
          `WITH keys AS (
             (SELECT 'deck' AS entity, id, sync_version AS version, false AS deleted FROM flashcard_decks
               WHERE user_id = $1 AND sync_version > $2 ORDER BY sync_version LIMIT $3)
             UNION ALL
             (SELECT 'card', id, sync_version, false FROM flashcards
               WHERE user_id = $1 AND sync_version > $2 ORDER BY sync_version LIMIT $3)
             UNION ALL
             (SELECT 'quiz', id, sync_version, false FROM quizzes
               WHERE user_id = $1 AND sync_version > $2 ORDER BY sync_version LIMIT $3)
             UNION ALL
             (SELECT entity, id, sync_version, true FROM sync_trash
               WHERE user_id = $1 AND sync_version > $2 ORDER BY sync_version LIMIT $3)
           ), page AS (
             SELECT * FROM keys ORDER BY version LIMIT $3
           )
           SELECT p.entity, p.id, p.version, p.deleted,
                  CASE
                    WHEN p.deleted THEN (SELECT t.data FROM sync_trash t WHERE t.user_id = $1 AND t.entity = p.entity AND t.id = p.id)
                    WHEN p.entity = 'deck' THEN (SELECT sync_deck_data(d) FROM flashcard_decks d WHERE d.id = p.id)
                    WHEN p.entity = 'card' THEN (SELECT sync_card_data(c) FROM flashcards c WHERE c.id = p.id)
                    ELSE (SELECT sync_quiz_data(q) FROM quizzes q WHERE q.id = p.id)
                  END AS data
           FROM page p
           ORDER BY p.version`,
          [userId, cursor, limit + 1],
        );
        const page = rows.slice(0, limit).map((row) => ({
          entity: row.entity,
          id: row.id,
          version: Number(row.version),
          deleted: row.deleted,
          data: toData(row.entity, row.data),
        }));
        const conflicts = [];
        for (const row of await tx.listOpenConflicts()) {
          conflicts.push({ row, state: await tx.getEntity(row.entity, row.entityId, { lock: false }) });
        }
        return {
          changes: page,
          cursor: page.length > 0 ? page[page.length - 1].version : cursor,
          hasMore: rows.length > limit,
          conflicts,
        };
      }));
    },

    async listHistory(userId, { entities, entityId = null, limit }) {
      const { rows } = await query(
        `SELECT h.id, h.entity, h.entity_id, h.reason, h.device_label, sync_ts(h.at) AS at, h.data
         FROM (
           SELECT id::text AS id, entity, entity_id, reason, device_label, created_at AS at, data, 0 AS source, seq AS ord
           FROM sync_history
           WHERE user_id = $1 AND entity = ANY($2::text[]) AND ($3::uuid IS NULL OR entity_id = $3::uuid)
           UNION ALL
           SELECT 'trash-' || entity || '-' || id, entity, id, 'deleted', deleted_by_label, deleted_at, data, 1, sync_version
           FROM sync_trash
           WHERE user_id = $1 AND entity = ANY($2::text[]) AND ($3::uuid IS NULL OR id = $3::uuid)
         ) h
         ORDER BY h.at DESC, h.source DESC, h.ord DESC
         LIMIT $4`,
        [userId, entities, entityId, limit],
      );
      return rows.map((row) => ({
        id: row.id,
        entity: row.entity,
        entityId: row.entity_id,
        section: sectionOf(row.entity),
        reason: row.reason,
        deviceLabel: row.device_label ?? null,
        at: row.at,
        data: row.id.startsWith('trash-') ? toData(row.entity, row.data) : row.data,
      }));
    },
  };
}
