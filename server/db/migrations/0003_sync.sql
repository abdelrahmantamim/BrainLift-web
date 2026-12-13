-- Offline sync (docs/OFFLINE_SYNC.md).
--
-- Every flashcard deck, flashcard and quiz gets a per-user version that grows
-- with each change, whoever makes it: the sync endpoints, the older REST
-- endpoints, or plain SQL. Row triggers do it, so no writer can forget.
-- Deleted rows are copied to `sync_trash` first, which is both the tombstone a
-- device needs and the copy a student can restore.
--
-- Assumes 0001 (tables) and 0002 (uuid user ids). Safe to run again.

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

-- One counter per user. The row is locked from a transaction's first change
-- until it commits, so versions become visible in the order they were handed
-- out and a device's cursor can never skip one.
CREATE TABLE IF NOT EXISTS sync_counters (
  user_id uuid PRIMARY KEY REFERENCES profiles (id) ON DELETE CASCADE,
  seq     bigint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_trash (
  user_id           uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  entity            text NOT NULL CHECK (entity IN ('deck', 'card', 'quiz')),
  id                uuid NOT NULL,
  -- the item as a pull returns it
  data              jsonb NOT NULL,
  deleted_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  sync_version      bigint NOT NULL,
  deleted_by_device text,
  deleted_by_label  text,
  -- a card that went because its deck was deleted comes back with the deck
  with_deck         boolean NOT NULL DEFAULT false,
  parent_id         uuid,
  -- the whole table row, so a restore brings back every column
  snapshot          jsonb NOT NULL,
  -- rows the delete cascaded to and that return with the item (quiz attempts)
  children          jsonb,
  PRIMARY KEY (user_id, entity, id)
);
CREATE INDEX IF NOT EXISTS sync_trash_user_version_idx ON sync_trash (user_id, sync_version);
CREATE INDEX IF NOT EXISTS sync_trash_id_idx ON sync_trash (id);
CREATE INDEX IF NOT EXISTS sync_trash_parent_idx ON sync_trash (user_id, parent_id) WHERE parent_id IS NOT NULL;

-- The result of every operation a device has pushed, so a retry is answered
-- from here instead of being applied twice.
CREATE TABLE IF NOT EXISTS sync_ops (
  user_id    uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  op_id      uuid NOT NULL,
  result     jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, op_id)
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  user_id     uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  id          uuid NOT NULL,
  entity      text NOT NULL CHECK (entity IN ('deck', 'card', 'quiz')),
  entity_id   uuid NOT NULL,
  deck_id     uuid,
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  "current"   jsonb NOT NULL,
  candidates  jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolution  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (user_id, id)
);
-- At most one open conflict per item.
CREATE UNIQUE INDEX IF NOT EXISTS sync_conflicts_one_open_idx
  ON sync_conflicts (user_id, entity, entity_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS sync_history (
  user_id      uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  seq          bigserial,
  entity       text NOT NULL CHECK (entity IN ('deck', 'card', 'quiz')),
  entity_id    uuid NOT NULL,
  -- conflict_unchosen | conflict_replaced | deleted
  reason       text NOT NULL,
  device_id    text,
  device_label text,
  data         jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS sync_history_user_entity_idx ON sync_history (user_id, entity, entity_id);

-- Every review a device reports, including the ones that arrived too late to
-- set the card's schedule. The id is the id of the operation that carried it.
CREATE TABLE IF NOT EXISTS flashcard_review_log (
  user_id     uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  id          uuid NOT NULL,
  card_id     uuid NOT NULL,
  deck_id     uuid,
  quality     integer NOT NULL,
  reviewed_at timestamptz NOT NULL,
  schedule    jsonb NOT NULL,
  device_id   text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS flashcard_review_log_card_idx ON flashcard_review_log (user_id, card_id, reviewed_at);

-- ---------------------------------------------------------------------------
-- 2. Columns
-- ---------------------------------------------------------------------------

ALTER TABLE flashcard_decks
  ADD COLUMN IF NOT EXISTS sync_version bigint,
  ADD COLUMN IF NOT EXISTS updated_at   timestamptz NOT NULL DEFAULT now();
ALTER TABLE quizzes
  ADD COLUMN IF NOT EXISTS sync_version bigint,
  ADD COLUMN IF NOT EXISTS updated_at   timestamptz NOT NULL DEFAULT now();
ALTER TABLE flashcards
  ADD COLUMN IF NOT EXISTS sync_version bigint,
  ADD COLUMN IF NOT EXISTS updated_at   timestamptz NOT NULL DEFAULT now(),
  -- copied from the deck: a card deleted by its deck's cascade no longer has a
  -- deck row to ask who owned it
  ADD COLUMN IF NOT EXISTS user_id      uuid,
  ADD COLUMN IF NOT EXISTS position     double precision;

-- ---------------------------------------------------------------------------
-- 3. Existing rows (runs before the triggers exist, so it is one pass per table)
-- ---------------------------------------------------------------------------

WITH numbered AS (
  SELECT f.id, d.user_id,
         row_number() OVER (PARTITION BY f.deck_id ORDER BY f.created_at, f.id) AS pos
  FROM flashcards f
  JOIN flashcard_decks d ON d.id = f.deck_id
)
UPDATE flashcards f
SET user_id  = COALESCE(f.user_id, n.user_id),
    position = COALESCE(f.position, n.pos)
FROM numbered n
WHERE n.id = f.id AND (f.user_id IS NULL OR f.position IS NULL);

WITH pending AS (
  SELECT 0 AS rank, 'deck' AS entity, t.id, t.user_id, t.created_at FROM flashcard_decks t WHERE t.sync_version IS NULL
  UNION ALL
  SELECT 0, 'quiz', t.id, t.user_id, t.created_at FROM quizzes t WHERE t.sync_version IS NULL
  UNION ALL
  SELECT 1, 'card', t.id, t.user_id, t.created_at FROM flashcards t WHERE t.sync_version IS NULL
), numbered AS (
  -- decks before their cards; rows without an account are left unversioned
  SELECT p.entity, p.id, p.user_id,
         COALESCE(c.seq, 0) + row_number() OVER (PARTITION BY p.user_id ORDER BY p.rank, p.created_at, p.id) AS version
  FROM pending p
  JOIN profiles u ON u.id = p.user_id
  LEFT JOIN sync_counters c ON c.user_id = p.user_id
), decks AS (
  UPDATE flashcard_decks t SET sync_version = n.version FROM numbered n WHERE n.entity = 'deck' AND n.id = t.id RETURNING 1
), quizzes_done AS (
  UPDATE quizzes t SET sync_version = n.version FROM numbered n WHERE n.entity = 'quiz' AND n.id = t.id RETURNING 1
), cards AS (
  UPDATE flashcards t SET sync_version = n.version FROM numbered n WHERE n.entity = 'card' AND n.id = t.id RETURNING 1
)
INSERT INTO sync_counters AS c (user_id, seq)
SELECT n.user_id, max(n.version) FROM numbered n GROUP BY n.user_id
ON CONFLICT (user_id) DO UPDATE SET seq = GREATEST(c.seq, EXCLUDED.seq);

CREATE INDEX IF NOT EXISTS flashcard_decks_user_sync_idx ON flashcard_decks (user_id, sync_version);
CREATE INDEX IF NOT EXISTS quizzes_user_sync_idx ON quizzes (user_id, sync_version);
CREATE INDEX IF NOT EXISTS flashcards_user_sync_idx ON flashcards (user_id, sync_version);
CREATE INDEX IF NOT EXISTS flashcards_deck_position_idx ON flashcards (deck_id, position);

-- ---------------------------------------------------------------------------
-- 4. Functions
-- ---------------------------------------------------------------------------

-- Next version for a user. NULL when the account no longer exists (its rows
-- are being removed by the cascade from `profiles`): nothing is recorded then.
CREATE OR REPLACE FUNCTION sync_bump(p_user_id uuid) RETURNS bigint
LANGUAGE sql AS $$
  INSERT INTO sync_counters AS c (user_id, seq)
  SELECT p.id, 1 FROM profiles p WHERE p.id = p_user_id
  ON CONFLICT (user_id) DO UPDATE SET seq = c.seq + 1
  RETURNING c.seq
$$;

-- Timestamps exactly as JavaScript prints them (UTC, milliseconds).
CREATE OR REPLACE FUNCTION sync_ts(p_at timestamptz) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- The three items as the sync API returns them. `tags` may be text[] or jsonb
-- depending on the age of the database; to_jsonb() reads both.
CREATE OR REPLACE FUNCTION sync_deck_data(d flashcard_decks) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'name', d.name,
    'category', d.category,
    'tags', COALESCE(to_jsonb(d.tags), '[]'::jsonb),
    'language', d.language,
    'fileId', d.file_id,
    'fileName', d.file_name,
    'createdAt', sync_ts(d.created_at),
    'lastReviewed', sync_ts(d.last_reviewed))
$$;

CREATE OR REPLACE FUNCTION sync_card_data(c flashcards) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'deckId', c.deck_id,
    'question', c.question,
    'answer', c.answer,
    'citation', c.citation,
    'position', c.position,
    'easeFactor', c.ease_factor,
    'interval', c."interval",
    'repetitions', c.repetitions,
    'nextDue', sync_ts(c.next_due),
    'lastReviewed', sync_ts(c.last_reviewed),
    'createdAt', sync_ts(c.created_at))
$$;

CREATE OR REPLACE FUNCTION sync_quiz_stats(p_quiz_id uuid) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'attempts', count(*),
    'bestScore', max(a.score),
    'lastAttempt', sync_ts(max(a.completed_at)))
  FROM quiz_attempts a
  WHERE a.quiz_id = p_quiz_id
$$;

CREATE OR REPLACE FUNCTION sync_quiz_data(q quizzes) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'title', q.title,
    'description', q.description,
    'questions', COALESCE(q.questions, '[]'::jsonb),
    'tags', COALESCE(to_jsonb(q.tags), '[]'::jsonb),
    'category', q.category,
    'difficulty', q.difficulty,
    'sourceType', q.source_type,
    'createdAt', sync_ts(q.created_at),
    'stats', sync_quiz_stats(q.id))
$$;

-- ---- versions -------------------------------------------------------------

CREATE OR REPLACE FUNCTION sync_stamp() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_version bigint;
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  v_version := sync_bump(NEW.user_id);
  IF v_version IS NOT NULL THEN
    NEW.sync_version := v_version;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION sync_stamp_card() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_owner uuid;
  v_version bigint;
BEGIN
  -- The owner always comes from the deck; it cannot be set by the writer.
  IF TG_OP = 'UPDATE' THEN
    v_owner := OLD.user_id;
    IF v_owner IS NULL OR NEW.deck_id IS DISTINCT FROM OLD.deck_id THEN v_owner := NULL; END IF;
  END IF;
  IF v_owner IS NULL THEN
    SELECT d.user_id INTO v_owner FROM flashcard_decks d WHERE d.id = NEW.deck_id;
  END IF;
  NEW.user_id := v_owner;
  -- Writers that do not know about ordering append.
  IF NEW.position IS NULL THEN
    SELECT COALESCE(max(f.position), 0) + 1 INTO NEW.position FROM flashcards f WHERE f.deck_id = NEW.deck_id;
  END IF;
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  v_version := sync_bump(NEW.user_id);
  IF v_version IS NOT NULL THEN
    NEW.sync_version := v_version;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;

-- A quiz's stats are part of what a pull returns, so recording (or removing)
-- an attempt is a change to the quiz.
CREATE OR REPLACE FUNCTION sync_touch_quiz() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Attempts returning with a restored quiz are part of that one change.
  IF COALESCE(current_setting('brainlift.sync_quiet', true), '') = '1' THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    UPDATE quizzes SET updated_at = now() WHERE id = NEW.quiz_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE quizzes SET updated_at = now() WHERE id = OLD.quiz_id;
  ELSE
    UPDATE quizzes SET updated_at = now() WHERE id IN (OLD.quiz_id, NEW.quiz_id);
  END IF;
  RETURN NULL;
END $$;

-- ---- trash ----------------------------------------------------------------

CREATE OR REPLACE FUNCTION sync_trash_put(
  p_user_id uuid, p_entity text, p_id uuid, p_data jsonb, p_snapshot jsonb,
  p_children jsonb, p_parent_id uuid, p_with_deck boolean
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_version bigint;
BEGIN
  IF p_user_id IS NULL OR COALESCE(current_setting('brainlift.sync_purge', true), '') = '1' THEN RETURN; END IF;
  v_version := sync_bump(p_user_id);
  IF v_version IS NULL THEN RETURN; END IF;

  -- A deleted copy is never overwritten: an older one under the same id moves to history.
  INSERT INTO sync_history (user_id, id, entity, entity_id, reason, device_id, device_label, data, created_at)
  SELECT t.user_id, md5(t.entity || ':' || t.id || ':' || t.sync_version)::uuid, t.entity, t.id, 'deleted',
         t.deleted_by_device, t.deleted_by_label, t.data, t.deleted_at
  FROM sync_trash t
  WHERE t.user_id = p_user_id AND t.entity = p_entity AND t.id = p_id
  ON CONFLICT DO NOTHING;

  INSERT INTO sync_trash AS t (user_id, entity, id, data, deleted_at, sync_version, deleted_by_device, deleted_by_label,
                               with_deck, parent_id, snapshot, children)
  VALUES (p_user_id, p_entity, p_id, p_data, clock_timestamp(), v_version,
          NULLIF(current_setting('brainlift.sync_device', true), ''),
          NULLIF(current_setting('brainlift.sync_label', true), ''),
          p_with_deck, p_parent_id, p_snapshot, p_children)
  ON CONFLICT (user_id, entity, id) DO UPDATE SET
    data = EXCLUDED.data, deleted_at = EXCLUDED.deleted_at, sync_version = EXCLUDED.sync_version,
    deleted_by_device = EXCLUDED.deleted_by_device, deleted_by_label = EXCLUDED.deleted_by_label,
    with_deck = EXCLUDED.with_deck, parent_id = EXCLUDED.parent_id, snapshot = EXCLUDED.snapshot,
    children = EXCLUDED.children;
END $$;

CREATE OR REPLACE FUNCTION sync_trash_deck() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- The older REST endpoint deletes a deck's cards and then the deck, as two
  -- statements. Those cards went with the deck all the same.
  IF NULLIF(current_setting('brainlift.sync_device', true), '') IS NULL THEN
    UPDATE sync_trash t SET with_deck = true
    WHERE t.user_id = OLD.user_id AND t.entity = 'card' AND t.parent_id = OLD.id
      AND NOT t.with_deck AND t.deleted_by_device IS NULL
      AND t.deleted_at >= clock_timestamp() - interval '30 seconds';
  END IF;
  PERFORM sync_trash_put(OLD.user_id, 'deck', OLD.id, sync_deck_data(OLD), to_jsonb(OLD), NULL, NULL, false);
  RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION sync_trash_card() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sync_trash_put(
    OLD.user_id, 'card', OLD.id, sync_card_data(OLD), to_jsonb(OLD), NULL, OLD.deck_id,
    COALESCE(current_setting('brainlift.sync_with_deck', true), '') = '1'
      OR NOT EXISTS (SELECT 1 FROM flashcard_decks d WHERE d.id = OLD.deck_id));
  RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION sync_trash_quiz() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sync_trash_put(
    OLD.user_id, 'quiz', OLD.id, sync_quiz_data(OLD), to_jsonb(OLD),
    (SELECT jsonb_agg(to_jsonb(a)) FROM quiz_attempts a WHERE a.quiz_id = OLD.id), NULL, false);
  RETURN OLD;
END $$;

-- Insert rows given as a JSON array of whole-row objects, naming only the
-- columns the objects carry: a column added to the table since the rows were
-- saved gets its default instead of NULL.
CREATE OR REPLACE FUNCTION sync_insert_rows(p_table regclass, p_rows jsonb) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_columns text;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN RETURN; END IF;
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_columns
  FROM pg_attribute a
  WHERE a.attrelid = p_table AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
    AND (p_rows -> 0) ? a.attname;
  IF v_columns IS NULL THEN RETURN; END IF;
  EXECUTE format(
    'INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_recordset(NULL::%s, $1) ON CONFLICT DO NOTHING',
    p_table, v_columns, v_columns, p_table) USING p_rows;
END $$;

-- Move an item from the trash back into its table. False when it is not there.
CREATE OR REPLACE FUNCTION sync_untrash(p_user_id uuid, p_entity text, p_id uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_snapshot jsonb;
  v_children jsonb;
BEGIN
  SELECT t.snapshot, t.children INTO v_snapshot, v_children
  FROM sync_trash t
  WHERE t.user_id = p_user_id AND t.entity = p_entity AND t.id = p_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_entity = 'deck' THEN
    PERFORM sync_insert_rows('flashcard_decks'::regclass, jsonb_build_array(v_snapshot));
  ELSIF p_entity = 'card' THEN
    PERFORM sync_insert_rows('flashcards'::regclass, jsonb_build_array(v_snapshot));
  ELSE
    PERFORM sync_insert_rows('quizzes'::regclass, jsonb_build_array(v_snapshot));
    PERFORM set_config('brainlift.sync_quiet', '1', true);
    PERFORM sync_insert_rows('quiz_attempts'::regclass, v_children);
    PERFORM set_config('brainlift.sync_quiet', '', true);
  END IF;

  DELETE FROM sync_trash t WHERE t.user_id = p_user_id AND t.entity = p_entity AND t.id = p_id;
  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Triggers
-- ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS sync_stamp ON flashcard_decks;
CREATE TRIGGER sync_stamp BEFORE INSERT OR UPDATE ON flashcard_decks
  FOR EACH ROW EXECUTE FUNCTION sync_stamp();
DROP TRIGGER IF EXISTS sync_stamp ON quizzes;
CREATE TRIGGER sync_stamp BEFORE INSERT OR UPDATE ON quizzes
  FOR EACH ROW EXECUTE FUNCTION sync_stamp();
DROP TRIGGER IF EXISTS sync_stamp ON flashcards;
CREATE TRIGGER sync_stamp BEFORE INSERT OR UPDATE ON flashcards
  FOR EACH ROW EXECUTE FUNCTION sync_stamp_card();

DROP TRIGGER IF EXISTS sync_trash ON flashcard_decks;
CREATE TRIGGER sync_trash BEFORE DELETE ON flashcard_decks
  FOR EACH ROW EXECUTE FUNCTION sync_trash_deck();
DROP TRIGGER IF EXISTS sync_trash ON flashcards;
CREATE TRIGGER sync_trash BEFORE DELETE ON flashcards
  FOR EACH ROW EXECUTE FUNCTION sync_trash_card();
DROP TRIGGER IF EXISTS sync_trash ON quizzes;
CREATE TRIGGER sync_trash BEFORE DELETE ON quizzes
  FOR EACH ROW EXECUTE FUNCTION sync_trash_quiz();

DROP TRIGGER IF EXISTS sync_touch_quiz ON quiz_attempts;
CREATE TRIGGER sync_touch_quiz AFTER INSERT OR UPDATE OR DELETE ON quiz_attempts
  FOR EACH ROW EXECUTE FUNCTION sync_touch_quiz();
