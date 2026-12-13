-- 0001_baseline.sql
--
-- The complete BrainLift schema for plain PostgreSQL (14+): every table, index
-- and SQL function the server uses. No extensions, roles or row-level security.
--
-- The file is written to be applied to two kinds of database:
--
--   * an EMPTY database       -> it creates everything;
--   * a database RESTORED FROM THE PREVIOUS HOST, which already holds most of
--     these objects (with data) -> every statement is a no-op where the object
--     exists, missing columns/indexes/functions are added, and host leftovers
--     (row-level security, foreign keys into the host's `auth` schema, grants
--     to the host's API roles) are removed.
--
-- That is why tables are declared as `CREATE TABLE IF NOT EXISTS` with only
-- their key, followed by `ADD COLUMN IF NOT EXISTS` for every other column, and
-- why foreign keys and unique indexes go through the guarded helpers below
-- instead of being written inline.
--
-- User ownership columns reference profiles(id). The link from profiles to the
-- sign-in tables ("user") is added by 0002_unified_user_ids.sql.

-- Settings for this file only; both are put back at the end, so that a
-- rehearsal (all pending files in one transaction) runs the following files
-- under the same settings as the real upgrade does.
SELECT set_config('brainlift.saved_search_path', current_setting('search_path'), true),
       set_config('brainlift.saved_check_function_bodies', current_setting('check_function_bodies'), true);
SET LOCAL search_path = public;
-- Function bodies are checked when they are called, not when they are created:
-- on a restored database a column may have a slightly different type than on a
-- fresh one, and that must not stop the upgrade.
SET LOCAL check_function_bodies = off;

-- ---------------------------------------------------------------------------
-- 0. Bookkeeping + helpers (the helpers live in pg_temp and are dropped at the
--    end of this file)
-- ---------------------------------------------------------------------------

-- Every decision a migration takes that an operator may want to review.
CREATE TABLE IF NOT EXISTS migration_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- wall-clock time, so notes written in one transaction keep their order
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS migration_notes_kind_idx ON migration_notes (kind);

-- The same note twice (the file being applied again by hand) is recorded once.
CREATE OR REPLACE FUNCTION pg_temp.bl_note(p_kind text, p_detail jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.migration_notes (kind, detail)
  SELECT p_kind, p_detail
  WHERE NOT EXISTS (SELECT 1 FROM public.migration_notes n WHERE n.kind = p_kind AND n.detail = p_detail);
$$;

-- Add `p_table.p_column -> p_ref_table.p_ref_column` unless the column already
-- has a foreign key to that table. The constraint is added NOT VALID and then
-- validated, so rows that already violate it (data restored from the old host)
-- never make the migration fail and are never deleted: the constraint stays
-- enforced for new rows and a note records what could not be validated.
CREATE OR REPLACE FUNCTION pg_temp.bl_fk(
  p_table text, p_column text, p_ref_table text, p_ref_column text, p_on_delete text
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_table regclass := to_regclass('public.' || quote_ident(p_table));
  v_ref   regclass := to_regclass('public.' || quote_ident(p_ref_table));
  v_name  text := p_table || '_' || p_column || '_fkey';
  v_orphans bigint;
BEGIN
  IF v_table IS NULL OR v_ref IS NULL THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.conrelid = v_table AND c.confrelid = v_ref
      AND array_length(c.conkey, 1) = 1 AND a.attname = p_column
  ) THEN RETURN; END IF;
  -- The conventional name can be taken by an older constraint that points
  -- somewhere else (the legacy `users` table); 0002 retires that one and
  -- renames ours back.
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = v_table AND c.conname = v_name) THEN
    v_name := v_name || '_p';
    IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = v_table AND c.conname = v_name) THEN RETURN; END IF;
  END IF;
  BEGIN
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I (%I) ON DELETE %s NOT VALID',
      p_table, v_name, p_column, p_ref_table, p_ref_column, p_on_delete);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.bl_note('foreign_key_skipped', jsonb_build_object(
      'table', p_table, 'column', p_column, 'references', p_ref_table || '.' || p_ref_column, 'error', SQLERRM));
    RETURN;
  END;
  BEGIN
    EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', p_table, v_name);
  EXCEPTION WHEN foreign_key_violation THEN
    EXECUTE format(
      'SELECT count(*) FROM public.%I t WHERE t.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.%I r WHERE r.%I = t.%I)',
      p_table, p_column, p_ref_table, p_ref_column, p_column) INTO v_orphans;
    PERFORM pg_temp.bl_note('foreign_key_not_validated', jsonb_build_object(
      'table', p_table, 'column', p_column, 'references', p_ref_table || '.' || p_ref_column,
      'constraint', v_name, 'rows_without_parent', v_orphans));
  END;
END $$;

-- Make `p_columns` unique on `p_table` unless a unique index on exactly those
-- columns already exists under any name.
CREATE OR REPLACE FUNCTION pg_temp.bl_unique(p_table text, p_columns text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_table regclass := to_regclass('public.' || quote_ident(p_table));
  v_list text;
BEGIN
  IF v_table IS NULL THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = v_table AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL
      AND (SELECT array_agg(a.attname::text ORDER BY a.attname::text)
             FROM unnest(i.indkey::int2[]) AS k(attnum)
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
          = (SELECT array_agg(c ORDER BY c) FROM unnest(p_columns) AS c)
  ) THEN RETURN; END IF;
  SELECT string_agg(quote_ident(c), ', ') INTO v_list FROM unnest(p_columns) AS c;
  BEGIN
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (%s)',
      p_table || '_' || array_to_string(p_columns, '_') || '_key', p_table, v_list);
  EXCEPTION WHEN unique_violation OR undefined_column THEN
    PERFORM pg_temp.bl_note('unique_index_skipped', jsonb_build_object(
      'table', p_table, 'columns', to_jsonb(p_columns), 'error', SQLERRM));
  END;
END $$;

-- Before `CREATE OR REPLACE FUNCTION`: drop overloads of `p_name` whose
-- arguments or result differ from the definition that follows. PostgreSQL
-- cannot change a function's result type or argument names in place, and a
-- second overload would make named-argument calls ambiguous. A function that
-- already has this exact signature is left alone and replaced in place.
CREATE OR REPLACE FUNCTION pg_temp.bl_function(p_name text, p_arguments text, p_result text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = p_name AND p.prokind = 'f'
      AND (pg_get_function_identity_arguments(p.oid) <> p_arguments OR pg_get_function_result(p.oid) <> p_result)
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.signature);
  END LOOP;
END $$;

-- Widen a column to text where the server stores ids it builds itself (a date,
-- "quiz:<id>", a client-chosen message id) and an older database declared uuid.
CREATE OR REPLACE FUNCTION pg_temp.bl_text_column(p_table text, p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO v_type FROM pg_attribute a
  WHERE a.attrelid = ('public.' || quote_ident(p_table))::regclass AND a.attname = p_column AND NOT a.attisdropped;
  IF v_type IS NULL OR v_type IN ('text', 'character varying') THEN RETURN; END IF;
  BEGIN
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I TYPE text USING %I::text', p_table, p_column, p_column);
    PERFORM pg_temp.bl_note('column_type_changed', jsonb_build_object('table', p_table, 'column', p_column, 'was', v_type, 'now', 'text'));
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.bl_note('column_type_not_changed', jsonb_build_object(
      'table', p_table, 'column', p_column, 'type', v_type, 'wanted', 'text', 'error', SQLERRM));
  END;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Leftovers of the previous host (all no-ops on a fresh database)
-- ---------------------------------------------------------------------------

DO $$
DECLARE r record;
BEGIN
  -- The server is the only client of this database and checks ownership in its
  -- own queries; row-level security policies written for the old host's API
  -- (they call auth.uid()) only get in the way.
  FOR r IN SELECT schemaname, tablename, policyname FROM pg_policies WHERE schemaname = 'public' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
  END LOOP;
  FOR r IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND (c.relrowsecurity OR c.relforcerowsecurity)
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', r.relname);
  END LOOP;

  -- Foreign keys into the old host's own `auth` schema. Users live in "user"
  -- and profiles; the equivalent links are (re)created below and in 0002.
  FOR r IN
    SELECT c.conname, c.conrelid::regclass AS tbl, c.confrelid::regclass::text AS target
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
    JOIN pg_class f ON f.oid = c.confrelid JOIN pg_namespace fn ON fn.oid = f.relnamespace
    WHERE c.contype = 'f' AND tn.nspname = 'public' AND fn.nspname = 'auth'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    PERFORM pg_temp.bl_note('host_foreign_key_dropped', jsonb_build_object(
      'table', r.tbl::text, 'constraint', r.conname, 'referenced', r.target));
  END LOOP;

  -- Column defaults that call into the `auth` schema (e.g. DEFAULT auth.uid()).
  FOR r IN
    SELECT c.relname, a.attname
    FROM pg_attrdef d
    JOIN pg_class c ON c.oid = d.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attgenerated = ''
      AND pg_get_expr(d.adbin, d.adrelid) ~ '\mauth\.'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP DEFAULT', r.relname, r.attname);
    PERFORM pg_temp.bl_note('host_default_dropped', jsonb_build_object('table', r.relname, 'column', r.attname));
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Sign-in tables (Better Auth 1.6 layout: quoted camelCase columns)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "user" (id text PRIMARY KEY);
ALTER TABLE "user"
  ADD COLUMN IF NOT EXISTS name            text NOT NULL,
  ADD COLUMN IF NOT EXISTS email           text NOT NULL,
  ADD COLUMN IF NOT EXISTS "emailVerified" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS image           text,
  ADD COLUMN IF NOT EXISTS "createdAt"     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updatedAt"     timestamptz NOT NULL DEFAULT now(),
  -- application columns
  ADD COLUMN IF NOT EXISTS role            text DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS metadata        jsonb DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY);
ALTER TABLE session
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz NOT NULL,
  ADD COLUMN IF NOT EXISTS token       text NOT NULL,
  ADD COLUMN IF NOT EXISTS "createdAt" timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updatedAt" timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "ipAddress" text,
  ADD COLUMN IF NOT EXISTS "userAgent" text,
  ADD COLUMN IF NOT EXISTS "userId"    text NOT NULL,
  -- where the session was created (web | mobile); set by the server from the request origin
  ADD COLUMN IF NOT EXISTS platform    text NOT NULL DEFAULT 'mobile';

CREATE TABLE IF NOT EXISTS account (id text PRIMARY KEY);
ALTER TABLE account
  ADD COLUMN IF NOT EXISTS "accountId"             text NOT NULL,
  ADD COLUMN IF NOT EXISTS "providerId"            text NOT NULL,
  ADD COLUMN IF NOT EXISTS "userId"                text NOT NULL,
  ADD COLUMN IF NOT EXISTS "accessToken"           text,
  ADD COLUMN IF NOT EXISTS "refreshToken"          text,
  ADD COLUMN IF NOT EXISTS "idToken"               text,
  ADD COLUMN IF NOT EXISTS "accessTokenExpiresAt"  timestamptz,
  ADD COLUMN IF NOT EXISTS "refreshTokenExpiresAt" timestamptz,
  ADD COLUMN IF NOT EXISTS scope                   text,
  ADD COLUMN IF NOT EXISTS password                text,
  ADD COLUMN IF NOT EXISTS "createdAt"             timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updatedAt"             timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS verification (id text PRIMARY KEY);
ALTER TABLE verification
  ADD COLUMN IF NOT EXISTS identifier  text NOT NULL,
  ADD COLUMN IF NOT EXISTS value       text NOT NULL,
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz NOT NULL,
  ADD COLUMN IF NOT EXISTS "createdAt" timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updatedAt" timestamptz NOT NULL DEFAULT now();

-- A row inserted without an id (hand-written SQL) gets a UUID instead of failing.
ALTER TABLE "user"       ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
ALTER TABLE session      ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
ALTER TABLE account      ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
ALTER TABLE verification ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;

SELECT pg_temp.bl_unique('user', ARRAY['email']);
SELECT pg_temp.bl_unique('session', ARRAY['token']);
SELECT pg_temp.bl_fk('session', 'userId', 'user', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('account', 'userId', 'user', 'id', 'CASCADE');
CREATE INDEX IF NOT EXISTS session_user_id_idx ON session ("userId");
CREATE INDEX IF NOT EXISTS session_expires_at_idx ON session ("expiresAt");
CREATE INDEX IF NOT EXISTS account_user_id_idx ON account ("userId");
CREATE INDEX IF NOT EXISTS account_provider_idx ON account ("providerId", "accountId");
CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification (identifier);
CREATE INDEX IF NOT EXISTS user_email_lower_idx ON "user" (lower(email));

-- ---------------------------------------------------------------------------
-- 3. Profiles: one row per user, keyed by the user's id
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS profiles (id uuid PRIMARY KEY);
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS email                 text,
  ADD COLUMN IF NOT EXISTS full_name             text,
  ADD COLUMN IF NOT EXISTS name                  text,
  ADD COLUMN IF NOT EXISTS username              text,
  ADD COLUMN IF NOT EXISTS avatar_url            text,
  ADD COLUMN IF NOT EXISTS chat_background_url   text,
  -- study level; NULL until the user has chosen one
  ADD COLUMN IF NOT EXISTS student_type          text,
  ADD COLUMN IF NOT EXISTS preferences           jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS subscription_tier     text NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS subscription_end_date timestamptz,
  ADD COLUMN IF NOT EXISTS is_active             boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS deleted_at            timestamptz,
  ADD COLUMN IF NOT EXISTS last_seen             timestamptz,
  ADD COLUMN IF NOT EXISTS last_active_at        timestamptz,
  ADD COLUMN IF NOT EXISTS push_token            text,
  -- usage metering (see reserve_feature_usage / finalize_feature_usage)
  ADD COLUMN IF NOT EXISTS daily_ai_requests     integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_ai_requests   integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_ai_requests     integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_request_date     date,
  ADD COLUMN IF NOT EXISTS week_start_date       date,
  ADD COLUMN IF NOT EXISTS daily_feature_usage    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS weekly_feature_usage   jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS lifetime_feature_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS cumulative_generation_count integer NOT NULL DEFAULT 0,
  -- experience points (maintained by award_xp)
  ADD COLUMN IF NOT EXISTS total_xp              integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_level         integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS level_name            text NOT NULL DEFAULT 'Curious Learner',
  ADD COLUMN IF NOT EXISTS study_streak          integer NOT NULL DEFAULT 0,
  -- sharing preferences
  ADD COLUMN IF NOT EXISTS share_quiz_results        boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS accept_shares_from_anyone boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at            timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at            timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS profiles_email_lower_idx ON profiles (lower(email));

-- A new user has no study level until they choose one (the apps ask on first
-- use). An older database may still force a value or fill one in.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'student_type'
      AND (is_nullable = 'NO' OR column_default IS NOT NULL)
  ) THEN
    ALTER TABLE profiles ALTER COLUMN student_type DROP NOT NULL, ALTER COLUMN student_type DROP DEFAULT;
    PERFORM pg_temp.bl_note('column_relaxed', jsonb_build_object(
      'table', 'profiles', 'column', 'student_type', 'change', 'no longer required and no default'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS profiles_total_xp_idx ON profiles (total_xp DESC);

-- ---------------------------------------------------------------------------
-- 4. Files
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS folders (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE folders
  ADD COLUMN IF NOT EXISTS user_id          uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS name             text NOT NULL,
  ADD COLUMN IF NOT EXISTS parent_folder_id uuid,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at       timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS folders_user_id_idx ON folders (user_id);

CREATE TABLE IF NOT EXISTS files (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE files
  ADD COLUMN IF NOT EXISTS user_id     uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS name        text NOT NULL,
  ADD COLUMN IF NOT EXISTS size        integer,
  ADD COLUMN IF NOT EXISTS type        text,
  -- storage key of the uploaded object; NULL when only the extracted text was kept
  ADD COLUMN IF NOT EXISTS path        text,
  ADD COLUMN IF NOT EXISTS folder_id   uuid,
  ADD COLUMN IF NOT EXISTS status      text,
  ADD COLUMN IF NOT EXISTS uploaded_at timestamptz NOT NULL DEFAULT now();
-- The admin pages read the same facts under older column names.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'files' AND column_name = 'created_at') THEN
    ALTER TABLE files ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
    UPDATE files SET created_at = uploaded_at WHERE created_at IS DISTINCT FROM uploaded_at;
  END IF;
END $$;
ALTER TABLE files ADD COLUMN IF NOT EXISTS filename text GENERATED ALWAYS AS (name) STORED;
CREATE INDEX IF NOT EXISTS files_user_uploaded_idx ON files (user_id, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS files_folder_id_idx ON files (folder_id);

CREATE TABLE IF NOT EXISTS file_chunks (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE file_chunks
  ADD COLUMN IF NOT EXISTS file_id     uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS chunk_index integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS content     text,
  ADD COLUMN IF NOT EXISTS metadata    jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at  timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS file_chunks_file_idx ON file_chunks (file_id, chunk_index);

CREATE TABLE IF NOT EXISTS generated_pdfs (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE generated_pdfs
  ADD COLUMN IF NOT EXISTS user_id    uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS filename   text,
  ADD COLUMN IF NOT EXISTS type       text,
  ADD COLUMN IF NOT EXISTS size       integer,
  ADD COLUMN IF NOT EXISTS metadata   jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS generated_pdfs_user_id_idx ON generated_pdfs (user_id);

-- ---------------------------------------------------------------------------
-- 5. Flashcards and quizzes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS flashcard_decks (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE flashcard_decks
  ADD COLUMN IF NOT EXISTS user_id             uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS file_id             uuid,
  ADD COLUMN IF NOT EXISTS name                text NOT NULL,
  ADD COLUMN IF NOT EXISTS file_name           text,
  ADD COLUMN IF NOT EXISTS difficulty          text,
  ADD COLUMN IF NOT EXISTS category            text DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS tags                text[] DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS language            text DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS custom_instructions text,
  ADD COLUMN IF NOT EXISTS last_reviewed       timestamptz,
  ADD COLUMN IF NOT EXISTS is_suspended        boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspension_reason   text,
  ADD COLUMN IF NOT EXISTS suspension_details  jsonb,
  ADD COLUMN IF NOT EXISTS created_at          timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at          timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS flashcard_decks_user_created_idx ON flashcard_decks (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS flashcards (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE flashcards
  ADD COLUMN IF NOT EXISTS deck_id       uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS question      text NOT NULL,
  ADD COLUMN IF NOT EXISTS answer        text NOT NULL,
  ADD COLUMN IF NOT EXISTS citation      text,
  -- spaced-repetition schedule (SM-2)
  ADD COLUMN IF NOT EXISTS next_due      timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS ease_factor   double precision DEFAULT 2.5,
  ADD COLUMN IF NOT EXISTS "interval"    integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS repetitions   integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reviewed timestamptz,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS flashcards_deck_created_idx ON flashcards (deck_id, created_at);
CREATE INDEX IF NOT EXISTS flashcards_next_due_idx ON flashcards (deck_id, next_due);

CREATE TABLE IF NOT EXISTS quizzes (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE quizzes
  ADD COLUMN IF NOT EXISTS user_id            uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS title              text NOT NULL DEFAULT 'Untitled Quiz',
  ADD COLUMN IF NOT EXISTS description        text,
  -- how it was made: topic | files | notes | manual | imported
  ADD COLUMN IF NOT EXISTS source_type        text,
  ADD COLUMN IF NOT EXISTS source_data        jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS questions          jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS question_count     integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tags               text[] DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS category           text DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS difficulty         text DEFAULT 'medium',
  ADD COLUMN IF NOT EXISTS is_public          boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_suspended       boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspension_reason  text,
  ADD COLUMN IF NOT EXISTS suspension_details jsonb,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at         timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS quizzes_user_created_idx ON quizzes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quiz_attempts (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE quiz_attempts
  ADD COLUMN IF NOT EXISTS quiz_id         uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS user_id         uuid NOT NULL,
  -- percentage, 0-100
  ADD COLUMN IF NOT EXISTS score           double precision,
  ADD COLUMN IF NOT EXISTS total_questions integer,
  ADD COLUMN IF NOT EXISTS answers         jsonb,
  -- seconds
  ADD COLUMN IF NOT EXISTS time_spent      integer,
  ADD COLUMN IF NOT EXISTS completed_at    timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_at      timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS quiz_attempts_user_created_idx ON quiz_attempts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS quiz_attempts_quiz_id_idx ON quiz_attempts (quiz_id);

-- Tables only read by admin statistics and the account-deletion sweep. They
-- predate flashcard_decks / quiz_attempts; nothing writes to them any more.
CREATE TABLE IF NOT EXISTS quiz_results (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE quiz_results
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS quiz_id    uuid,
  ADD COLUMN IF NOT EXISTS score      double precision,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS quiz_results_user_id_idx ON quiz_results (user_id);

CREATE TABLE IF NOT EXISTS flashcard_sets (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE flashcard_sets
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS title      text,
  ADD COLUMN IF NOT EXISTS card_count integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS flashcard_sets_user_id_idx ON flashcard_sets (user_id);

CREATE TABLE IF NOT EXISTS flashcard_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE flashcard_sessions
  ADD COLUMN IF NOT EXISTS user_id       uuid,
  ADD COLUMN IF NOT EXISTS set_id        uuid,
  ADD COLUMN IF NOT EXISTS cards_studied integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS accuracy      double precision,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS flashcard_sessions_user_id_idx ON flashcard_sessions (user_id);

CREATE TABLE IF NOT EXISTS flashcard_progress (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE flashcard_progress
  ADD COLUMN IF NOT EXISTS user_id      uuid,
  ADD COLUMN IF NOT EXISTS flashcard_id uuid,
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS flashcard_progress_user_id_idx ON flashcard_progress (user_id);

CREATE TABLE IF NOT EXISTS activity_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE activity_logs
  ADD COLUMN IF NOT EXISTS user_id       uuid,
  ADD COLUMN IF NOT EXISTS activity_type text,
  ADD COLUMN IF NOT EXISTS metadata      jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS activity_logs_user_id_idx ON activity_logs (user_id);

-- ---------------------------------------------------------------------------
-- 6. Chat. A conversation is a study_sessions row; its messages are
--    chat_conversations rows (one per message) with session_id = the conversation.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS study_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE study_sessions
  ADD COLUMN IF NOT EXISTS user_id    uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS title      text,
  ADD COLUMN IF NOT EXISTS subject    text DEFAULT 'General',
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS study_sessions_user_created_idx ON study_sessions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chat_conversations (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS user_id    uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS session_id uuid,
  ADD COLUMN IF NOT EXISTS message_id text,
  ADD COLUMN IF NOT EXISTS role       text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS content    text,
  ADD COLUMN IF NOT EXISTS metadata   jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS chat_conversations_session_created_idx ON chat_conversations (session_id, created_at);
CREATE INDEX IF NOT EXISTS chat_conversations_user_created_idx ON chat_conversations (user_id, created_at);

-- Read by the PDF export of very old conversations; nothing writes to it.
CREATE TABLE IF NOT EXISTS chat_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS user_id         uuid,
  ADD COLUMN IF NOT EXISTS conversation_id uuid,
  ADD COLUMN IF NOT EXISTS session_id      uuid,
  ADD COLUMN IF NOT EXISTS role            text,
  ADD COLUMN IF NOT EXISTS content         text,
  ADD COLUMN IF NOT EXISTS created_at      timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS chat_messages_conversation_idx ON chat_messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS chat_messages_session_idx ON chat_messages (session_id, created_at);

-- ---------------------------------------------------------------------------
-- 7. Activity, goals, achievements, experience points, usage metering
-- ---------------------------------------------------------------------------

-- One row per completed activity (quiz, flashcard session, chat, upload).
CREATE TABLE IF NOT EXISTS user_study_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_study_sessions
  ADD COLUMN IF NOT EXISTS user_id            uuid NOT NULL,
  -- quiz | flashcard | chat | file_upload | file_study
  ADD COLUMN IF NOT EXISTS session_type       text NOT NULL,
  ADD COLUMN IF NOT EXISTS content_id         uuid,
  ADD COLUMN IF NOT EXISTS content_title      text,
  ADD COLUMN IF NOT EXISTS start_time         timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS end_time           timestamptz,
  ADD COLUMN IF NOT EXISTS duration_minutes   integer,
  ADD COLUMN IF NOT EXISTS score              double precision,
  ADD COLUMN IF NOT EXISTS questions_answered integer,
  ADD COLUMN IF NOT EXISTS correct_answers    integer,
  ADD COLUMN IF NOT EXISTS metadata           jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_user_study_sessions_user_time ON user_study_sessions (user_id, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_user_study_sessions_type ON user_study_sessions (session_type);
CREATE INDEX IF NOT EXISTS idx_user_study_sessions_content ON user_study_sessions (content_id);
-- A flashcard session is recorded once per client-generated completion id.
CREATE UNIQUE INDEX IF NOT EXISTS user_study_sessions_flashcard_completion_unique
  ON user_study_sessions (user_id, ((metadata ->> 'completionId')))
  WHERE session_type = 'flashcard' AND metadata ->> 'completionId' IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_daily_goals (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_daily_goals
  ADD COLUMN IF NOT EXISTS user_id             uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS goal_date           date NOT NULL,
  ADD COLUMN IF NOT EXISTS quiz_goal           integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS flashcard_goal      integer DEFAULT 10,
  ADD COLUMN IF NOT EXISTS chat_goal           integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS file_goal           integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS study_time_goal     integer DEFAULT 30,
  ADD COLUMN IF NOT EXISTS quiz_completed      integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS flashcards_reviewed integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS chat_sessions       integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS files_uploaded      integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS study_time_minutes  integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_completed        boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS created_at          timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at          timestamptz DEFAULT now();
SELECT pg_temp.bl_unique('user_daily_goals', ARRAY['user_id', 'goal_date']);

CREATE TABLE IF NOT EXISTS user_achievements (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_achievements
  ADD COLUMN IF NOT EXISTS user_id                 uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS achievement_type        text NOT NULL,
  ADD COLUMN IF NOT EXISTS achievement_key         text NOT NULL,
  ADD COLUMN IF NOT EXISTS achievement_name        text NOT NULL,
  ADD COLUMN IF NOT EXISTS achievement_description text,
  ADD COLUMN IF NOT EXISTS icon                    text,
  ADD COLUMN IF NOT EXISTS points_awarded          integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unlocked_at             timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS metadata                jsonb DEFAULT '{}'::jsonb;
SELECT pg_temp.bl_unique('user_achievements', ARRAY['user_id', 'achievement_key']);
CREATE INDEX IF NOT EXISTS idx_user_achievements_user_id ON user_achievements (user_id);

CREATE TABLE IF NOT EXISTS user_stats_daily (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_stats_daily
  ADD COLUMN IF NOT EXISTS user_id                  uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS stats_date               date NOT NULL,
  ADD COLUMN IF NOT EXISTS total_quizzes            integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_flashcards         integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_chat_sessions      integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_files_uploaded     integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_study_minutes      integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_points             integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_streak           integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS best_streak              integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS average_quiz_score       double precision,
  ADD COLUMN IF NOT EXISTS total_questions_answered integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_correct_answers    integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at               timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at               timestamptz DEFAULT now();
SELECT pg_temp.bl_unique('user_stats_daily', ARRAY['user_id', 'stats_date']);

CREATE TABLE IF NOT EXISTS user_recent_activities (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_recent_activities
  ADD COLUMN IF NOT EXISTS user_id       uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS activity_type text NOT NULL,
  ADD COLUMN IF NOT EXISTS title         text NOT NULL,
  ADD COLUMN IF NOT EXISTS description   text,
  ADD COLUMN IF NOT EXISTS icon          text,
  ADD COLUMN IF NOT EXISTS metadata      jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS points_earned integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_user_recent_activities_user_time ON user_recent_activities (user_id, created_at DESC);

-- Ledger behind profiles.total_xp. Written only by award_xp().
CREATE TABLE IF NOT EXISTS xp_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE xp_transactions
  ADD COLUMN IF NOT EXISTS user_id     uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS amount      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reason      text,
  ADD COLUMN IF NOT EXISTS source_type text,
  -- what was rewarded (activity id, date of a daily login, ...)
  ADD COLUMN IF NOT EXISTS source_id   text,
  ADD COLUMN IF NOT EXISTS metadata    jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at  timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS xp_transactions_user_created_idx ON xp_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS xp_transactions_source_idx ON xp_transactions (user_id, source_type, source_id);

-- A metered operation in flight: reserved before the work, committed or
-- released after it, so a failed generation does not use up the quota.
CREATE TABLE IF NOT EXISTS feature_usage_reservations (operation_id uuid PRIMARY KEY);
ALTER TABLE feature_usage_reservations
  ADD COLUMN IF NOT EXISTS user_id      uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS feature      text NOT NULL,
  ADD COLUMN IF NOT EXISTS period       text NOT NULL,
  ADD COLUMN IF NOT EXISTS bucket_start date NOT NULL,
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS expires_at   timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  ADD COLUMN IF NOT EXISTS finalized_at timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.feature_usage_reservations'::regclass
                 AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%period%') THEN
    ALTER TABLE feature_usage_reservations ADD CONSTRAINT feature_usage_reservations_period_check
      CHECK (period IN ('daily', 'weekly', 'lifetime'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.feature_usage_reservations'::regclass
                 AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%') THEN
    ALTER TABLE feature_usage_reservations ADD CONSTRAINT feature_usage_reservations_status_check
      CHECK (status IN ('pending', 'committed', 'released', 'expired'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS feature_usage_reservations_admission_idx
  ON feature_usage_reservations (user_id, feature, period, bucket_start, status);

-- ---------------------------------------------------------------------------
-- 8. Sharing and moderation
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS shareable_links (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE shareable_links
  -- the short public id used in share URLs (generate_share_id)
  ADD COLUMN IF NOT EXISTS share_id         text NOT NULL,
  ADD COLUMN IF NOT EXISTS user_id          uuid NOT NULL,
  -- quiz | flashcards | chat
  ADD COLUMN IF NOT EXISTS content_type     text NOT NULL,
  ADD COLUMN IF NOT EXISTS content_id       text NOT NULL,
  ADD COLUMN IF NOT EXISTS title            text,
  ADD COLUMN IF NOT EXISTS description      text,
  ADD COLUMN IF NOT EXISTS thumbnail_url    text,
  ADD COLUMN IF NOT EXISTS metadata         jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS settings         jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS expires_at       timestamptz,
  ADD COLUMN IF NOT EXISTS is_active        boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS view_count       integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS import_count     integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_viewed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS last_imported_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_reason text,
  ADD COLUMN IF NOT EXISTS suspended_at     timestamptz,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at       timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('shareable_links', ARRAY['share_id']);
CREATE INDEX IF NOT EXISTS shareable_links_user_created_idx ON shareable_links (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS shareable_links_content_idx ON shareable_links (content_type, content_id);

CREATE TABLE IF NOT EXISTS share_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE share_events
  ADD COLUMN IF NOT EXISTS share_id    text NOT NULL,
  -- view | preview | import | ...
  ADD COLUMN IF NOT EXISTS event_type  text NOT NULL,
  ADD COLUMN IF NOT EXISTS user_id     uuid,
  ADD COLUMN IF NOT EXISTS session_id  text,
  ADD COLUMN IF NOT EXISTS device_info jsonb,
  ADD COLUMN IF NOT EXISTS referrer    text,
  ADD COLUMN IF NOT EXISTS ip_address  text,
  ADD COLUMN IF NOT EXISTS user_agent  text,
  ADD COLUMN IF NOT EXISTS created_at  timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS share_events_share_created_idx ON share_events (share_id, created_at DESC);
CREATE INDEX IF NOT EXISTS share_events_user_id_idx ON share_events (user_id);

-- "A sent B a share link by email": drives the per-recipient rate limits.
CREATE TABLE IF NOT EXISTS share_tracking (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE share_tracking
  ADD COLUMN IF NOT EXISTS sender_id         uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS recipient_email   text NOT NULL,
  ADD COLUMN IF NOT EXISTS share_id          text,
  ADD COLUMN IF NOT EXISTS share_type        text,
  ADD COLUMN IF NOT EXISTS notification_sent boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_imported     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS shared_at         timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS share_tracking_recipient_idx ON share_tracking (recipient_email, shared_at DESC);
CREATE INDEX IF NOT EXISTS share_tracking_sender_idx ON share_tracking (sender_id, shared_at DESC);

CREATE TABLE IF NOT EXISTS import_tracking (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE import_tracking
  ADD COLUMN IF NOT EXISTS share_id      text,
  ADD COLUMN IF NOT EXISTS share_type    text,
  -- the importing user; older rows carry it in imported_by, newer ones in user_id
  ADD COLUMN IF NOT EXISTS user_id       uuid,
  ADD COLUMN IF NOT EXISTS imported_by   uuid,
  ADD COLUMN IF NOT EXISTS sender_id     uuid,
  ADD COLUMN IF NOT EXISTS share_results boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS quiz_taken    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS quiz_taken_at timestamptz,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS import_tracking_user_share_idx ON import_tracking (user_id, share_id);
CREATE INDEX IF NOT EXISTS import_tracking_imported_by_idx ON import_tracking (imported_by);
CREATE INDEX IF NOT EXISTS import_tracking_sender_idx ON import_tracking (sender_id);

-- "User U already has a copy of shared content C" (prevents double imports).
CREATE TABLE IF NOT EXISTS imported_content (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE imported_content
  ADD COLUMN IF NOT EXISTS user_id             uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS share_id            text,
  ADD COLUMN IF NOT EXISTS content_type        text,
  ADD COLUMN IF NOT EXISTS original_content_id text,
  ADD COLUMN IF NOT EXISTS imported_content_id text,
  ADD COLUMN IF NOT EXISTS created_at          timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS imported_content_user_original_idx ON imported_content (user_id, original_content_id);

CREATE TABLE IF NOT EXISTS content_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE content_reports
  ADD COLUMN IF NOT EXISTS share_id         text NOT NULL,
  ADD COLUMN IF NOT EXISTS reporter_id      uuid,
  ADD COLUMN IF NOT EXISTS reason           text,
  ADD COLUMN IF NOT EXISTS details          text,
  -- pending | resolved | dismissed
  ADD COLUMN IF NOT EXISTS status           text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS resolution_notes text,
  ADD COLUMN IF NOT EXISTS resolved_by      uuid,
  ADD COLUMN IF NOT EXISTS resolved_at      timestamptz,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS content_reports_share_idx ON content_reports (share_id);
CREATE INDEX IF NOT EXISTS content_reports_reporter_idx ON content_reports (reporter_id);
CREATE INDEX IF NOT EXISTS content_reports_status_idx ON content_reports (status, created_at DESC);

CREATE TABLE IF NOT EXISTS user_blocklist (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE user_blocklist
  ADD COLUMN IF NOT EXISTS user_id         uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS blocked_user_id uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS reason          text,
  ADD COLUMN IF NOT EXISTS blocked_at      timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('user_blocklist', ARRAY['user_id', 'blocked_user_id']);
CREATE INDEX IF NOT EXISTS user_blocklist_blocked_user_idx ON user_blocklist (blocked_user_id);

CREATE TABLE IF NOT EXISTS spam_confirmations (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE spam_confirmations
  ADD COLUMN IF NOT EXISTS recipient_id uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS sender_id    uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS share_id     text,
  -- pending | confirmed | rejected
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS responded_at timestamptz;
CREATE INDEX IF NOT EXISTS spam_confirmations_recipient_idx ON spam_confirmations (recipient_id, status);
CREATE INDEX IF NOT EXISTS spam_confirmations_sender_idx ON spam_confirmations (sender_id);

CREATE TABLE IF NOT EXISTS moderation_queue (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE moderation_queue
  ADD COLUMN IF NOT EXISTS content_type text NOT NULL,
  ADD COLUMN IF NOT EXISTS content_id   text NOT NULL,
  ADD COLUMN IF NOT EXISTS user_id      uuid,
  ADD COLUMN IF NOT EXISTS scan_results jsonb,
  -- pending | flagged | reviewed | approved | rejected
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'pending',
  -- none | low | medium | high
  ADD COLUMN IF NOT EXISTS severity     text,
  ADD COLUMN IF NOT EXISTS reviewer_id  uuid,
  ADD COLUMN IF NOT EXISTS review_notes text,
  ADD COLUMN IF NOT EXISTS reviewed_at  timestamptz,
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS moderation_queue_status_idx ON moderation_queue (status, created_at);
CREATE INDEX IF NOT EXISTS moderation_queue_user_id_idx ON moderation_queue (user_id);

CREATE TABLE IF NOT EXISTS share_access_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE share_access_logs
  ADD COLUMN IF NOT EXISTS share_id   text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS action     text,
  ADD COLUMN IF NOT EXISTS ip_address text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS share_access_logs_created_idx ON share_access_logs (created_at);

-- ---------------------------------------------------------------------------
-- 9. Notifications
-- ---------------------------------------------------------------------------

-- One row per device (Expo push token) or browser (Web Push endpoint).
CREATE TABLE IF NOT EXISTS push_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE push_tokens
  ADD COLUMN IF NOT EXISTS user_id      uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS token        text NOT NULL,
  -- ios | android | web
  ADD COLUMN IF NOT EXISTS device_type  text DEFAULT 'ios',
  ADD COLUMN IF NOT EXISTS device_info  jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS is_active    boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at   timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('push_tokens', ARRAY['token']);
CREATE INDEX IF NOT EXISTS push_tokens_user_active_idx ON push_tokens (user_id, is_active);

CREATE TABLE IF NOT EXISTS notification_preferences (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS user_id                uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS enabled                boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS push_enabled           boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS email_enabled          boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS in_app_enabled         boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS daily_reminder         boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS daily_reminder_time    time NOT NULL DEFAULT '09:00:00',
  ADD COLUMN IF NOT EXISTS weekly_summary         boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS achievement_alerts     boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS quiz_reminders         boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS study_streak_reminders boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS custom_schedules       jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS quiet_hours_enabled    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS quiet_hours_start      time DEFAULT '22:00:00',
  ADD COLUMN IF NOT EXISTS quiet_hours_end        time DEFAULT '08:00:00',
  ADD COLUMN IF NOT EXISTS frequency              text,
  ADD COLUMN IF NOT EXISTS categories             jsonb,
  ADD COLUMN IF NOT EXISTS created_at             timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at             timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('notification_preferences', ARRAY['user_id']);

-- What was pushed to a device, per token. `read` is set by the app.
CREATE TABLE IF NOT EXISTS notification_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_history
  ADD COLUMN IF NOT EXISTS user_id       uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS push_token_id uuid,
  ADD COLUMN IF NOT EXISTS title         text,
  ADD COLUMN IF NOT EXISTS body          text,
  ADD COLUMN IF NOT EXISTS data          jsonb,
  ADD COLUMN IF NOT EXISTS status        text,
  ADD COLUMN IF NOT EXISTS error_message text,
  ADD COLUMN IF NOT EXISTS read          boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sent_at       timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notification_history_user_sent_idx ON notification_history (user_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS notification_history_sent_idx ON notification_history (sent_at);

CREATE TABLE IF NOT EXISTS notification_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_logs
  ADD COLUMN IF NOT EXISTS user_id       uuid,
  ADD COLUMN IF NOT EXISTS push_token_id uuid,
  ADD COLUMN IF NOT EXISTS title         text,
  ADD COLUMN IF NOT EXISTS body          text,
  ADD COLUMN IF NOT EXISTS data          jsonb,
  ADD COLUMN IF NOT EXISTS status        text,
  ADD COLUMN IF NOT EXISTS error_message text,
  ADD COLUMN IF NOT EXISTS sent_at       timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notification_logs_user_sent_idx ON notification_logs (user_id, sent_at DESC);

-- Notifications waiting to be sent. Two writers use this table: the scheduler
-- (notification_type/title/body/data/priority/scheduled_for/attempts/...) and the
-- retry queue used while the push provider is failing (notification/retry_count/...).
CREATE TABLE IF NOT EXISTS notification_queue (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_queue
  ADD COLUMN IF NOT EXISTS user_id           uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS notification_type text,
  ADD COLUMN IF NOT EXISTS title             text,
  ADD COLUMN IF NOT EXISTS body              text,
  ADD COLUMN IF NOT EXISTS data              jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS priority          integer DEFAULT 5,
  ADD COLUMN IF NOT EXISTS scheduled_for     timestamptz,
  ADD COLUMN IF NOT EXISTS status            text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS attempts          integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_attempt_at   timestamptz,
  ADD COLUMN IF NOT EXISTS error_message     text,
  ADD COLUMN IF NOT EXISTS notification      jsonb,
  ADD COLUMN IF NOT EXISTS retry_count       integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error        text,
  ADD COLUMN IF NOT EXISTS sent_at           timestamptz,
  ADD COLUMN IF NOT EXISTS created_at        timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notification_queue_pending_idx ON notification_queue (status, scheduled_for);
CREATE INDEX IF NOT EXISTS notification_queue_user_id_idx ON notification_queue (user_id);

CREATE TABLE IF NOT EXISTS notification_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_templates
  ADD COLUMN IF NOT EXISTS name       text NOT NULL,
  ADD COLUMN IF NOT EXISTS title      text NOT NULL,
  ADD COLUMN IF NOT EXISTS body       text NOT NULL,
  ADD COLUMN IF NOT EXISTS data       jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS category   text,
  ADD COLUMN IF NOT EXISTS is_active  boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notification_templates_name_idx ON notification_templates (name);

CREATE TABLE IF NOT EXISTS notification_campaigns (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notification_campaigns
  ADD COLUMN IF NOT EXISTS name           text NOT NULL,
  ADD COLUMN IF NOT EXISTS template_id    uuid,
  ADD COLUMN IF NOT EXISTS custom_title   text,
  ADD COLUMN IF NOT EXISTS custom_body    text,
  ADD COLUMN IF NOT EXISTS custom_data    jsonb,
  -- all | active | inactive | custom
  ADD COLUMN IF NOT EXISTS target_segment text,
  ADD COLUMN IF NOT EXISTS target_filters jsonb,
  ADD COLUMN IF NOT EXISTS scheduled_at   timestamptz,
  -- draft | scheduled | sent
  ADD COLUMN IF NOT EXISTS status         text NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS created_by     uuid,
  ADD COLUMN IF NOT EXISTS created_at     timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at     timestamptz NOT NULL DEFAULT now();

-- Notifications sent from the admin dashboard, one row per recipient.
CREATE TABLE IF NOT EXISTS notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS user_id      uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS title        text,
  ADD COLUMN IF NOT EXISTS body         text,
  ADD COLUMN IF NOT EXISTS data         jsonb,
  -- sent | failed
  ADD COLUMN IF NOT EXISTS status       text,
  ADD COLUMN IF NOT EXISTS error        text,
  ADD COLUMN IF NOT EXISTS is_broadcast boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sent_at      timestamptz,
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications (created_at DESC);

CREATE TABLE IF NOT EXISTS scheduled_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE scheduled_notifications
  -- one recipient (user_id) or a list / segment (user_ids, segment)
  ADD COLUMN IF NOT EXISTS user_id       uuid,
  ADD COLUMN IF NOT EXISTS user_ids      text[],
  ADD COLUMN IF NOT EXISTS segment       text,
  ADD COLUMN IF NOT EXISTS template_id   uuid,
  ADD COLUMN IF NOT EXISTS custom_title  text,
  ADD COLUMN IF NOT EXISTS custom_body   text,
  ADD COLUMN IF NOT EXISTS custom_data   jsonb,
  ADD COLUMN IF NOT EXISTS scheduled_for timestamptz NOT NULL DEFAULT now(),
  -- pending | sent | cancelled | failed
  ADD COLUMN IF NOT EXISTS status        text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS created_by    uuid,
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS scheduled_notifications_due_idx ON scheduled_notifications (status, scheduled_for);
CREATE INDEX IF NOT EXISTS scheduled_notifications_user_id_idx ON scheduled_notifications (user_id);

-- In-app alerts raised by the server itself (e.g. the traffic-surge monitor).
CREATE TABLE IF NOT EXISTS push_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE push_notifications
  ADD COLUMN IF NOT EXISTS user_id    uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS title      text,
  ADD COLUMN IF NOT EXISTS body       text,
  ADD COLUMN IF NOT EXISTS data       jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS push_notifications_created_idx ON push_notifications (created_at);
CREATE INDEX IF NOT EXISTS push_notifications_user_id_idx ON push_notifications (user_id);

-- ---------------------------------------------------------------------------
-- 10. Configuration, model routing, abuse monitoring
-- ---------------------------------------------------------------------------

-- Key/value settings edited from the admin dashboard. The server has built-in
-- defaults for every key, so both tables start empty.
CREATE TABLE IF NOT EXISTS app_config (key text PRIMARY KEY);
ALTER TABLE app_config
  ADD COLUMN IF NOT EXISTS value      jsonb,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY);
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS value       jsonb,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS created_at  timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at  timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('app_settings', ARRAY['key']);

CREATE TABLE IF NOT EXISTS ai_models (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE ai_models
  ADD COLUMN IF NOT EXISTS provider           text NOT NULL,
  ADD COLUMN IF NOT EXISTS model_name         text NOT NULL,
  ADD COLUMN IF NOT EXISTS display_name       text,
  ADD COLUMN IF NOT EXISTS api_endpoint       text,
  -- NAME of the environment variable that holds the key, never the key itself
  ADD COLUMN IF NOT EXISTS api_key_env_var    text,
  ADD COLUMN IF NOT EXISTS capabilities       jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS cost_per_1k_tokens double precision DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_tokens         integer,
  ADD COLUMN IF NOT EXISTS temperature        double precision,
  ADD COLUMN IF NOT EXISTS is_active          boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at         timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('ai_models', ARRAY['model_name']);

-- Which model serves which feature (chat, quiz, flashcards, ...).
CREATE TABLE IF NOT EXISTS model_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE model_assignments
  ADD COLUMN IF NOT EXISTS feature    text NOT NULL,
  ADD COLUMN IF NOT EXISTS model_id   uuid,
  ADD COLUMN IF NOT EXISTS is_active  boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('model_assignments', ARRAY['feature']);

-- Per-endpoint rate limits that override the built-in ones.
CREATE TABLE IF NOT EXISTS rate_limits (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE rate_limits
  ADD COLUMN IF NOT EXISTS endpoint_pattern         text NOT NULL,
  ADD COLUMN IF NOT EXISTS window_ms                integer NOT NULL DEFAULT 900000,
  ADD COLUMN IF NOT EXISTS max_requests             integer NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS message                  text,
  ADD COLUMN IF NOT EXISTS skip_successful_requests boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS skip_failed_requests     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active                boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at               timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at               timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('rate_limits', ARRAY['endpoint_pattern']);

CREATE TABLE IF NOT EXISTS device_fingerprints (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE device_fingerprints
  ADD COLUMN IF NOT EXISTS fingerprint  text NOT NULL,
  ADD COLUMN IF NOT EXISTS user_id      uuid NOT NULL,
  ADD COLUMN IF NOT EXISTS ip_address   text,
  ADD COLUMN IF NOT EXISTS device_info  jsonb,
  ADD COLUMN IF NOT EXISTS access_count integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_seen    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_at   timestamptz NOT NULL DEFAULT now();
SELECT pg_temp.bl_unique('device_fingerprints', ARRAY['fingerprint', 'user_id']);
CREATE INDEX IF NOT EXISTS device_fingerprints_user_seen_idx ON device_fingerprints (user_id, last_seen DESC);
CREATE INDEX IF NOT EXISTS device_fingerprints_last_seen_idx ON device_fingerprints (last_seen);

-- A detected traffic surge (the "viral event" monitor).
CREATE TABLE IF NOT EXISTS viral_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE viral_events
  ADD COLUMN IF NOT EXISTS event_type text,
  ADD COLUMN IF NOT EXISTS metrics    jsonb,
  ADD COLUMN IF NOT EXISTS conditions jsonb,
  ADD COLUMN IF NOT EXISTS started_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS ended_at   timestamptz,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS viral_events_started_idx ON viral_events (started_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE audit_logs
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS action     text,
  ADD COLUMN IF NOT EXISTS details    jsonb,
  ADD COLUMN IF NOT EXISTS ip_address text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at);

-- Columns an older database may have declared as uuid (no-ops on a fresh one).
SELECT pg_temp.bl_text_column('xp_transactions', 'source_id');
SELECT pg_temp.bl_text_column('chat_conversations', 'message_id');

-- ---------------------------------------------------------------------------
-- 11. Foreign keys
--     pg_temp.bl_fk(table, column, referenced table, referenced column, ON DELETE)
--     Constraint names are <table>_<column>_fkey; the server's embedded selects
--     refer to some of them by name.
-- ---------------------------------------------------------------------------

-- owned by a user: removed with the user
SELECT pg_temp.bl_fk(t, 'user_id', 'profiles', 'id', 'CASCADE')
FROM unnest(ARRAY[
  'folders', 'files', 'generated_pdfs', 'flashcard_decks', 'quizzes', 'quiz_attempts',
  'quiz_results', 'flashcard_sets', 'flashcard_sessions', 'flashcard_progress', 'activity_logs',
  'study_sessions', 'chat_conversations', 'chat_messages',
  'user_study_sessions', 'user_daily_goals', 'user_achievements', 'user_stats_daily',
  'user_recent_activities', 'xp_transactions', 'feature_usage_reservations',
  'shareable_links', 'import_tracking', 'imported_content', 'user_blocklist', 'moderation_queue',
  'push_tokens', 'notification_preferences', 'notification_history', 'notification_logs',
  'notification_queue', 'notifications', 'scheduled_notifications', 'push_notifications',
  'device_fingerprints'
]) AS t;
SELECT pg_temp.bl_fk('share_tracking', 'sender_id', 'profiles', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('import_tracking', 'imported_by', 'profiles', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('user_blocklist', 'blocked_user_id', 'profiles', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('spam_confirmations', 'recipient_id', 'profiles', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('spam_confirmations', 'sender_id', 'profiles', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('content_reports', 'reporter_id', 'profiles', 'id', 'CASCADE');
-- kept when the referenced user goes away
SELECT pg_temp.bl_fk('import_tracking', 'sender_id', 'profiles', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('share_events', 'user_id', 'profiles', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('share_access_logs', 'user_id', 'profiles', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('audit_logs', 'user_id', 'profiles', 'id', 'SET NULL');

-- structure
SELECT pg_temp.bl_fk('folders', 'parent_folder_id', 'folders', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('files', 'folder_id', 'folders', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('file_chunks', 'file_id', 'files', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('flashcard_decks', 'file_id', 'files', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('flashcards', 'deck_id', 'flashcard_decks', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('quiz_attempts', 'quiz_id', 'quizzes', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('chat_conversations', 'session_id', 'study_sessions', 'id', 'CASCADE');
SELECT pg_temp.bl_fk('share_events', 'share_id', 'shareable_links', 'share_id', 'CASCADE');
SELECT pg_temp.bl_fk('content_reports', 'share_id', 'shareable_links', 'share_id', 'CASCADE');
SELECT pg_temp.bl_fk('notification_history', 'push_token_id', 'push_tokens', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('notification_logs', 'push_token_id', 'push_tokens', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('notification_campaigns', 'template_id', 'notification_templates', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('scheduled_notifications', 'template_id', 'notification_templates', 'id', 'SET NULL');
SELECT pg_temp.bl_fk('model_assignments', 'model_id', 'ai_models', 'id', 'SET NULL');

-- ---------------------------------------------------------------------------
-- 12. Functions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION update_updated_at_column() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.user_daily_goals'::regclass
                 AND tgname = 'update_user_daily_goals_updated_at') THEN
    CREATE TRIGGER update_user_daily_goals_updated_at BEFORE UPDATE ON user_daily_goals
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.user_stats_daily'::regclass
                 AND tgname = 'update_user_stats_daily_updated_at') THEN
    CREATE TRIGGER update_user_stats_daily_updated_at BEFORE UPDATE ON user_stats_daily
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  END IF;
END $$;

-- ---- experience points ----------------------------------------------------

-- Level for a total. The thresholds and names are the ones the clients show
-- (web/src/styles/playground-theme.ts, server/routes/xp.routes.js); change all
-- three together.
SELECT pg_temp.bl_function('xp_level_for', 'p_total_xp integer', 'TABLE(level integer, name text)');
CREATE OR REPLACE FUNCTION xp_level_for(p_total_xp integer)
RETURNS TABLE(level integer, name text)
LANGUAGE sql IMMUTABLE AS $$
  SELECT l.level, l.name
  FROM (VALUES
    (1, 'Curious Learner', 0), (2, 'Rising Star', 200), (3, 'Quick Learner', 500),
    (4, 'Eager Student', 900), (5, 'Knowledge Seeker', 1500), (6, 'Brain Builder', 2500),
    (7, 'Scholar', 3500), (8, 'Master Mind', 5000), (9, 'Grandmaster', 7000), (10, 'Legend', 10000)
  ) AS l(level, name, min_xp)
  WHERE l.min_xp <= GREATEST(COALESCE(p_total_xp, 0), 0)
  ORDER BY l.level DESC
  LIMIT 1;
$$;

-- Add XP to a user: one xp_transactions row plus profiles.total_xp /
-- current_level / level_name, atomically.
--
-- A reward that names its source (p_source_id) is granted once per
-- (user, source type, source id): calling again for the same source returns the
-- current totals and writes nothing, so retries and replays cannot double-count.
-- Without a source id every call counts. Returns no row when the user has no profile.
SELECT pg_temp.bl_function('award_xp',
  'p_user_id uuid, p_amount integer, p_reason text, p_source_type text, p_source_id text, p_metadata jsonb',
  'TABLE(new_total_xp integer, new_level integer, new_level_name text, level_changed boolean)');
CREATE OR REPLACE FUNCTION award_xp(
  p_user_id uuid, p_amount integer, p_reason text, p_source_type text,
  p_source_id text DEFAULT NULL, p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS TABLE(new_total_xp integer, new_level integer, new_level_name text, level_changed boolean)
LANGUAGE plpgsql AS $$
DECLARE
  v_amount    integer := GREATEST(COALESCE(p_amount, 0), 0);
  v_total     integer;
  v_old_level integer;
  v_level     integer;
  v_name      text;
BEGIN
  -- The row lock serialises awards for one user, which makes the "already
  -- rewarded" check below safe against concurrent calls.
  SELECT p.total_xp, p.current_level INTO v_total, v_old_level
  FROM profiles p WHERE p.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_total := COALESCE(v_total, 0);
  v_old_level := COALESCE(v_old_level, 1);

  IF p_source_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM xp_transactions t
    WHERE t.user_id = p_user_id AND t.source_type IS NOT DISTINCT FROM p_source_type AND t.source_id = p_source_id
  ) THEN
    SELECT l.level, l.name INTO v_level, v_name FROM xp_level_for(v_total) l;
    RETURN QUERY SELECT v_total, v_level, v_name, false;
    RETURN;
  END IF;

  INSERT INTO xp_transactions (user_id, amount, reason, source_type, source_id, metadata)
  VALUES (p_user_id, v_amount, p_reason, p_source_type, p_source_id, COALESCE(p_metadata, '{}'::jsonb));

  v_total := v_total + v_amount;
  SELECT l.level, l.name INTO v_level, v_name FROM xp_level_for(v_total) l;
  UPDATE profiles SET total_xp = v_total, current_level = v_level, level_name = v_name WHERE id = p_user_id;

  RETURN QUERY SELECT v_total, v_level, v_name, v_level <> v_old_level;
END $$;

-- ---- streaks and daily statistics -----------------------------------------

-- Consecutive days (ending today or yesterday) with at least one activity.
SELECT pg_temp.bl_function('calculate_user_streak', 'p_user_id uuid', 'integer');
CREATE OR REPLACE FUNCTION calculate_user_streak(p_user_id uuid) RETURNS integer
LANGUAGE plpgsql STABLE AS $$
DECLARE
  streak_count integer := 0;
  check_date   date := CURRENT_DATE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM user_study_sessions s
                 WHERE s.user_id = p_user_id AND s.start_time::date = check_date) THEN
    -- nothing yet today: a streak that reached yesterday is still alive
    check_date := check_date - 1;
  END IF;
  WHILE streak_count < 3650 AND EXISTS (
    SELECT 1 FROM user_study_sessions s WHERE s.user_id = p_user_id AND s.start_time::date = check_date
  ) LOOP
    streak_count := streak_count + 1;
    check_date := check_date - 1;
  END LOOP;
  RETURN streak_count;
END $$;

-- Recompute today's user_stats_daily row from user_study_sessions.
SELECT pg_temp.bl_function('update_user_daily_stats', 'p_user_id uuid', 'void');
CREATE OR REPLACE FUNCTION update_user_daily_stats(p_user_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  today_date     date := CURRENT_DATE;
  v_streak       integer := calculate_user_streak(p_user_id);
  v_best_streak  integer;
  v_points       integer;
BEGIN
  SELECT COALESCE(MAX(d.best_streak), 0) INTO v_best_streak FROM user_stats_daily d WHERE d.user_id = p_user_id;
  SELECT COALESCE(SUM(a.points_awarded), 0) INTO v_points FROM user_achievements a WHERE a.user_id = p_user_id;

  INSERT INTO user_stats_daily (
    user_id, stats_date, total_quizzes, total_flashcards, total_chat_sessions, total_files_uploaded,
    total_study_minutes, total_points, current_streak, best_streak, average_quiz_score,
    total_questions_answered, total_correct_answers
  )
  SELECT
    p_user_id, today_date,
    count(*) FILTER (WHERE s.session_type = 'quiz'),
    count(*) FILTER (WHERE s.session_type = 'flashcard'),
    count(*) FILTER (WHERE s.session_type = 'chat'),
    count(*) FILTER (WHERE s.session_type IN ('file_upload', 'file_study')),
    COALESCE(sum(s.duration_minutes), 0),
    v_points, v_streak, GREATEST(v_best_streak, v_streak),
    avg(s.score) FILTER (WHERE s.session_type = 'quiz' AND s.score IS NOT NULL),
    COALESCE(sum(s.questions_answered), 0),
    COALESCE(sum(s.correct_answers), 0)
  FROM user_study_sessions s
  WHERE s.user_id = p_user_id AND s.start_time::date = today_date
  ON CONFLICT (user_id, stats_date) DO UPDATE SET
    total_quizzes            = EXCLUDED.total_quizzes,
    total_flashcards         = EXCLUDED.total_flashcards,
    total_chat_sessions      = EXCLUDED.total_chat_sessions,
    total_files_uploaded     = EXCLUDED.total_files_uploaded,
    total_study_minutes      = EXCLUDED.total_study_minutes,
    total_points             = EXCLUDED.total_points,
    current_streak           = EXCLUDED.current_streak,
    best_streak              = EXCLUDED.best_streak,
    average_quiz_score       = EXCLUDED.average_quiz_score,
    total_questions_answered = EXCLUDED.total_questions_answered,
    total_correct_answers    = EXCLUDED.total_correct_answers,
    updated_at               = now();
END $$;

-- Totals for the profile page.
--   correct_answers = sum over attempts of round(score% * total_questions)
--   average_score   = mean attempt score (0-100), halves rounded up
--   *_sessions      = chat conversations with at least one message (in the last 7 days)
--   study_hours     = recorded activity time
SELECT pg_temp.bl_function('get_user_stats', 'p_user_id uuid',
  'TABLE(total_quizzes integer, total_questions integer, correct_answers integer, average_score integer, weekly_sessions integer, total_sessions integer, weekly_quizzes integer, study_hours double precision)');
CREATE OR REPLACE FUNCTION get_user_stats(p_user_id uuid)
RETURNS TABLE(
  total_quizzes integer, total_questions integer, correct_answers integer, average_score integer,
  weekly_sessions integer, total_sessions integer, weekly_quizzes integer, study_hours double precision
)
LANGUAGE sql STABLE AS $$
  SELECT
    q.total_quizzes, q.total_questions, q.correct_answers, q.average_score,
    c.weekly_sessions, c.total_sessions, q.weekly_quizzes, s.study_hours
  FROM
    (SELECT count(*)::integer AS total_quizzes,
            COALESCE(sum(a.total_questions), 0)::integer AS total_questions,
            COALESCE(sum(round((COALESCE(a.score, 0) * COALESCE(a.total_questions, 0) / 100.0)::numeric)), 0)::integer AS correct_answers,
            COALESCE(round(avg(a.score)::numeric), 0)::integer AS average_score,
            (count(*) FILTER (WHERE a.created_at >= now() - interval '7 days'))::integer AS weekly_quizzes
       FROM quiz_attempts a WHERE a.user_id = p_user_id) q,
    (SELECT count(DISTINCT m.session_id)::integer AS total_sessions,
            (count(DISTINCT m.session_id) FILTER (WHERE m.created_at >= now() - interval '7 days'))::integer AS weekly_sessions
       FROM chat_conversations m WHERE m.user_id = p_user_id) c,
    (SELECT COALESCE(round(sum(u.duration_minutes) / 60.0, 1), 0)::double precision AS study_hours
       FROM user_study_sessions u WHERE u.user_id = p_user_id) s;
$$;

-- ---- quizzes --------------------------------------------------------------

SELECT pg_temp.bl_function('get_user_quizzes', 'p_user_id uuid',
  'TABLE(id uuid, title text, description text, question_count integer, created_at timestamp with time zone, source_type text, tags jsonb, category text, difficulty text, attempts integer, best_score double precision, last_attempt timestamp with time zone)');
CREATE OR REPLACE FUNCTION get_user_quizzes(p_user_id uuid)
RETURNS TABLE(
  id uuid, title text, description text, question_count integer, created_at timestamptz,
  source_type text, tags jsonb, category text, difficulty text,
  attempts integer, best_score double precision, last_attempt timestamptz
)
LANGUAGE sql STABLE AS $$
  SELECT q.id, q.title, q.description, q.question_count, q.created_at,
         q.source_type, to_jsonb(q.tags), q.category, q.difficulty,
         count(a.id)::integer, max(a.score)::double precision, max(COALESCE(a.completed_at, a.created_at))
  FROM quizzes q
  LEFT JOIN quiz_attempts a ON a.quiz_id = q.id AND a.user_id = p_user_id
  WHERE q.user_id = p_user_id
  GROUP BY q.id
  ORDER BY q.created_at DESC;
$$;

-- ---- chat -----------------------------------------------------------------

-- The newest p_limit messages of a conversation, newest first (the caller reverses them).
SELECT pg_temp.bl_function('get_conversation_messages',
  'p_conversation_id uuid, p_user_id uuid, p_limit integer',
  'TABLE(id uuid, role text, content text, created_at timestamp with time zone)');
CREATE OR REPLACE FUNCTION get_conversation_messages(
  p_conversation_id uuid, p_user_id uuid, p_limit integer DEFAULT 20
) RETURNS TABLE(id uuid, role text, content text, created_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT m.id, m.role::text, m.content, m.created_at
  FROM chat_conversations m
  WHERE m.session_id = p_conversation_id AND m.user_id = p_user_id
  ORDER BY m.created_at DESC
  LIMIT p_limit;
$$;

-- A user's conversations, newest first, with the last message and message count.
SELECT pg_temp.bl_function('get_user_chat_sessions',
  'p_user_id uuid, p_limit integer, p_offset integer',
  'TABLE(id uuid, title text, subject text, created_at timestamp with time zone, updated_at timestamp with time zone, last_message text, message_count integer)');
CREATE OR REPLACE FUNCTION get_user_chat_sessions(
  p_user_id uuid, p_limit integer DEFAULT 20, p_offset integer DEFAULT 0
) RETURNS TABLE(
  id uuid, title text, subject text, created_at timestamptz, updated_at timestamptz,
  last_message text, message_count integer
)
LANGUAGE sql STABLE AS $$
  SELECT s.id, s.title, COALESCE(s.subject, 'General'), s.created_at,
         COALESCE(m.last_at, s.created_at), m.last_message, COALESCE(m.message_count, 0)
  FROM study_sessions s
  LEFT JOIN LATERAL (
    SELECT count(*)::integer AS message_count,
           max(c.created_at) AS last_at,
           (SELECT c2.content FROM chat_conversations c2
             WHERE c2.session_id = s.id ORDER BY c2.created_at DESC LIMIT 1) AS last_message
    FROM chat_conversations c WHERE c.session_id = s.id
  ) m ON true
  WHERE s.user_id = p_user_id
  ORDER BY s.created_at DESC
  LIMIT p_limit OFFSET p_offset;
$$;

-- The first p_chunk_limit text chunks of each file, one row per file:
-- chunks = [{ "index": <chunk_index>, "content": <text> }, ...].
-- Pass p_user_id to restrict the result to files that user owns.
SELECT pg_temp.bl_function('get_chat_file_chunks',
  'p_file_ids uuid[], p_chunk_limit integer, p_user_id uuid',
  'TABLE(file_id uuid, file_name text, chunks jsonb)');
CREATE OR REPLACE FUNCTION get_chat_file_chunks(
  p_file_ids uuid[], p_chunk_limit integer DEFAULT 10, p_user_id uuid DEFAULT NULL
) RETURNS TABLE(file_id uuid, file_name text, chunks jsonb)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.name,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('index', c.chunk_index, 'content', c.content) ORDER BY c.chunk_index)
           FROM (SELECT fc.chunk_index, fc.content FROM file_chunks fc
                  WHERE fc.file_id = f.id ORDER BY fc.chunk_index LIMIT p_chunk_limit) c
         ), '[]'::jsonb)
  FROM files f
  WHERE f.id = ANY(p_file_ids) AND (p_user_id IS NULL OR f.user_id = p_user_id);
$$;

SELECT pg_temp.bl_function('get_file_chunk_counts', 'p_file_ids uuid[]', 'TABLE(file_id uuid, chunk_count integer)');
CREATE OR REPLACE FUNCTION get_file_chunk_counts(p_file_ids uuid[])
RETURNS TABLE(file_id uuid, chunk_count integer)
LANGUAGE sql STABLE AS $$
  SELECT fc.file_id, count(*)::integer FROM file_chunks fc WHERE fc.file_id = ANY(p_file_ids) GROUP BY fc.file_id;
$$;

-- ---- settings -------------------------------------------------------------

SELECT pg_temp.bl_function('get_app_setting', 'p_key text', 'jsonb');
CREATE OR REPLACE FUNCTION get_app_setting(p_key text) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT s.value FROM app_settings s WHERE s.key = p_key;
$$;

-- ---- sharing --------------------------------------------------------------

-- A new 10-character id for a share URL, not yet used by any link.
SELECT pg_temp.bl_function('generate_share_id', '', 'text');
CREATE OR REPLACE FUNCTION generate_share_id() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  bytes    bytea;
  result   text;
BEGIN
  LOOP
    -- gen_random_uuid() draws from the server's cryptographic generator; bytes
    -- 6-8 carry the fixed version/variant bits and are skipped.
    bytes := uuid_send(gen_random_uuid());
    result := '';
    FOR i IN 0..15 LOOP
      CONTINUE WHEN i BETWEEN 6 AND 8;
      EXIT WHEN length(result) = 10;
      result := result || substr(alphabet, 1 + get_byte(bytes, i) % 62, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM shareable_links l WHERE l.share_id = result);
  END LOOP;
  RETURN result;
END $$;

SELECT pg_temp.bl_function('increment_share_view', 'p_share_id text', 'void');
CREATE OR REPLACE FUNCTION increment_share_view(p_share_id text) RETURNS void
LANGUAGE sql AS $$
  UPDATE shareable_links SET view_count = COALESCE(view_count, 0) + 1, last_viewed_at = now()
  WHERE share_id = p_share_id;
$$;

SELECT pg_temp.bl_function('increment_share_import', 'p_share_id text', 'void');
CREATE OR REPLACE FUNCTION increment_share_import(p_share_id text) RETURNS void
LANGUAGE sql AS $$
  UPDATE shareable_links SET import_count = COALESCE(import_count, 0) + 1, last_imported_at = now()
  WHERE share_id = p_share_id;
$$;

-- Distinct people whose report of this link has not been dismissed.
SELECT pg_temp.bl_function('get_share_report_count', 'p_share_id text', 'integer');
CREATE OR REPLACE FUNCTION get_share_report_count(p_share_id text) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT count(DISTINCT r.reporter_id)::integer
  FROM content_reports r
  WHERE r.share_id = p_share_id AND r.status <> 'dismissed';
$$;

SELECT pg_temp.bl_function('get_moderation_stats', 'p_days integer',
  'TABLE(total_items integer, pending_items integer, flagged_items integer, reviewed_items integer, high_severity integer, medium_severity integer, low_severity integer)');
CREATE OR REPLACE FUNCTION get_moderation_stats(p_days integer DEFAULT 7)
RETURNS TABLE(
  total_items integer, pending_items integer, flagged_items integer, reviewed_items integer,
  high_severity integer, medium_severity integer, low_severity integer
)
LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer,
         (count(*) FILTER (WHERE m.status = 'pending'))::integer,
         (count(*) FILTER (WHERE m.status = 'flagged'))::integer,
         (count(*) FILTER (WHERE m.status NOT IN ('pending', 'flagged')))::integer,
         (count(*) FILTER (WHERE m.severity = 'high'))::integer,
         (count(*) FILTER (WHERE m.severity = 'medium'))::integer,
         (count(*) FILTER (WHERE m.severity = 'low'))::integer
  FROM moderation_queue m
  WHERE m.created_at >= now() - make_interval(days => GREATEST(COALESCE(p_days, 7), 0));
$$;

SELECT pg_temp.bl_function('get_viral_event_stats', 'p_days integer',
  'TABLE(total_events integer, active_events integer, avg_duration_minutes double precision, max_duration_minutes double precision, events_by_hour jsonb)');
CREATE OR REPLACE FUNCTION get_viral_event_stats(p_days integer DEFAULT 30)
RETURNS TABLE(
  total_events integer, active_events integer,
  avg_duration_minutes double precision, max_duration_minutes double precision, events_by_hour jsonb
)
LANGUAGE sql STABLE AS $$
  WITH recent AS (
    SELECT v.started_at, v.ended_at,
           extract(epoch FROM (v.ended_at - v.started_at)) / 60.0 AS minutes
    FROM viral_events v
    WHERE v.started_at >= now() - make_interval(days => GREATEST(COALESCE(p_days, 30), 0))
  )
  SELECT count(*)::integer,
         (count(*) FILTER (WHERE r.ended_at IS NULL))::integer,
         COALESCE(round(avg(r.minutes)::numeric, 1), 0)::double precision,
         COALESCE(round(max(r.minutes)::numeric, 1), 0)::double precision,
         COALESCE((SELECT jsonb_object_agg(h.hour, h.n)
                   FROM (SELECT extract(hour FROM r2.started_at)::integer AS hour, count(*) AS n
                         FROM recent r2 GROUP BY 1) h), '{}'::jsonb)
  FROM recent r;
$$;

-- ---- notifications --------------------------------------------------------

SELECT pg_temp.bl_function('get_user_notification_stats', 'p_user_id uuid',
  'TABLE(total_sent integer, total_opened integer, open_rate double precision, last_notification_at timestamp with time zone)');
CREATE OR REPLACE FUNCTION get_user_notification_stats(p_user_id uuid)
RETURNS TABLE(total_sent integer, total_opened integer, open_rate double precision, last_notification_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT s.total_sent, s.total_opened,
         CASE WHEN s.total_sent > 0 THEN round(100.0 * s.total_opened / s.total_sent, 1)::double precision ELSE 0 END,
         s.last_at
  FROM (SELECT (count(*) FILTER (WHERE h.status = 'sent'))::integer AS total_sent,
               (count(*) FILTER (WHERE h.status = 'sent' AND h.read))::integer AS total_opened,
               max(h.sent_at) AS last_at
          FROM notification_history h WHERE h.user_id = p_user_id) s;
$$;

-- ---- usage metering -------------------------------------------------------
-- p_limit: -1 = unlimited, 0 = blocked, N = cap per period (daily | weekly | lifetime).
-- p_today and p_week_start are computed by the caller so that bucket boundaries
-- match the application's.

-- Superseded by reserve/finalize/release below; kept for callers that still
-- check-and-count in one step.
SELECT pg_temp.bl_function('check_and_increment_usage',
  'p_user_id uuid, p_feature text, p_period text, p_limit integer, p_today date, p_week_start date',
  'TABLE(allowed boolean, current_usage integer)');
CREATE OR REPLACE FUNCTION check_and_increment_usage(
  p_user_id uuid, p_feature text, p_period text, p_limit integer, p_today date, p_week_start date
) RETURNS TABLE(allowed boolean, current_usage integer)
LANGUAGE plpgsql AS $$
DECLARE
  v_profile profiles%ROWTYPE;
  v_used int;
  v_is_new_day boolean;
  v_is_new_week boolean;
  v_daily jsonb;
  v_weekly jsonb;
  v_lifetime jsonb;
BEGIN
  SELECT * INTO v_profile FROM profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0; RETURN;
  END IF;

  v_is_new_day  := (v_profile.last_request_date IS DISTINCT FROM p_today);
  v_is_new_week := (v_profile.week_start_date  IS DISTINCT FROM p_week_start);

  IF p_period = 'lifetime' THEN
    v_used := COALESCE((v_profile.lifetime_feature_usage ->> p_feature)::int, 0);
  ELSIF p_period = 'weekly' THEN
    v_used := CASE WHEN v_is_new_week THEN 0
                   ELSE COALESCE((v_profile.weekly_feature_usage ->> p_feature)::int, 0) END;
  ELSE
    v_used := CASE WHEN v_is_new_day THEN 0
                   ELSE COALESCE((v_profile.daily_feature_usage ->> p_feature)::int, 0) END;
  END IF;

  IF p_limit = 0 THEN
    RETURN QUERY SELECT false, v_used; RETURN;
  END IF;
  IF p_limit <> -1 AND v_used >= p_limit THEN
    RETURN QUERY SELECT false, v_used; RETURN;
  END IF;

  -- The daily bucket is always counted (reporting), resetting on a new day.
  v_daily := CASE WHEN v_is_new_day THEN '{}'::jsonb
                  ELSE COALESCE(v_profile.daily_feature_usage, '{}'::jsonb) END;
  v_daily := jsonb_set(v_daily, ARRAY[p_feature],
              to_jsonb(COALESCE((v_daily ->> p_feature)::int, 0) + 1));

  v_weekly   := COALESCE(v_profile.weekly_feature_usage, '{}'::jsonb);
  v_lifetime := COALESCE(v_profile.lifetime_feature_usage, '{}'::jsonb);

  IF p_period = 'weekly' THEN
    v_weekly := CASE WHEN v_is_new_week THEN '{}'::jsonb ELSE v_weekly END;
    v_weekly := jsonb_set(v_weekly, ARRAY[p_feature],
                 to_jsonb(COALESCE((v_weekly ->> p_feature)::int, 0) + 1));
  ELSIF p_period = 'lifetime' THEN
    v_lifetime := jsonb_set(v_lifetime, ARRAY[p_feature],
                   to_jsonb(COALESCE((v_lifetime ->> p_feature)::int, 0) + 1));
  END IF;

  UPDATE profiles SET
    daily_feature_usage    = v_daily,
    weekly_feature_usage   = v_weekly,
    lifetime_feature_usage = v_lifetime,
    last_request_date      = p_today,
    week_start_date        = CASE WHEN p_period = 'weekly' THEN p_week_start ELSE week_start_date END,
    daily_ai_requests      = CASE WHEN v_is_new_day THEN 1 ELSE COALESCE(daily_ai_requests, 0) + 1 END,
    total_ai_requests      = COALESCE(total_ai_requests, 0) + 1
  WHERE id = p_user_id;

  RETURN QUERY SELECT true, v_used;
END $$;

-- Reserve one unit of quota for an operation that is about to start.
-- allowed = false when the limit (counting other in-flight reservations) is
-- reached. Calling again with the same operation id is harmless.
SELECT pg_temp.bl_function('reserve_feature_usage',
  'p_operation_id uuid, p_user_id uuid, p_feature text, p_period text, p_limit integer, p_today date, p_week_start date',
  'TABLE(allowed boolean, current_usage integer)');
CREATE OR REPLACE FUNCTION reserve_feature_usage(
  p_operation_id uuid, p_user_id uuid, p_feature text, p_period text, p_limit integer, p_today date, p_week_start date
) RETURNS TABLE(allowed boolean, current_usage integer)
LANGUAGE plpgsql AS $$
DECLARE p profiles%ROWTYPE; bucket date; used integer; pending integer;
BEGIN
  SELECT * INTO p FROM profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT false, 0; RETURN; END IF;
  bucket := CASE p_period WHEN 'daily' THEN p_today WHEN 'weekly' THEN p_week_start ELSE DATE '1970-01-01' END;
  IF EXISTS (SELECT 1 FROM feature_usage_reservations r WHERE r.operation_id = p_operation_id
    AND (r.user_id <> p_user_id OR r.feature <> p_feature OR r.period <> p_period OR r.bucket_start <> bucket)) THEN
    RETURN QUERY SELECT false, 0; RETURN;
  END IF;
  UPDATE feature_usage_reservations SET status = 'expired', finalized_at = now()
    WHERE user_id = p_user_id AND feature = p_feature AND status = 'pending' AND expires_at <= now();
  IF EXISTS (SELECT 1 FROM feature_usage_reservations r
             WHERE r.operation_id = p_operation_id AND r.status IN ('pending', 'committed')) THEN
    RETURN QUERY SELECT true, 0; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM feature_usage_reservations r WHERE r.operation_id = p_operation_id) THEN
    RETURN QUERY SELECT false, 0; RETURN;
  END IF;
  used := CASE p_period
    WHEN 'lifetime' THEN COALESCE((p.lifetime_feature_usage ->> p_feature)::int, 0)
    WHEN 'weekly' THEN CASE WHEN p.week_start_date = p_week_start
                            THEN COALESCE((p.weekly_feature_usage ->> p_feature)::int, 0) ELSE 0 END
    ELSE CASE WHEN p.last_request_date = p_today
              THEN COALESCE((p.daily_feature_usage ->> p_feature)::int, 0) ELSE 0 END END;
  SELECT count(*)::int INTO pending FROM feature_usage_reservations r
    WHERE r.user_id = p_user_id AND r.feature = p_feature AND r.period = p_period
      AND r.bucket_start = bucket AND r.status = 'pending';
  IF p_limit >= 0 AND used + pending >= p_limit THEN RETURN QUERY SELECT false, used + pending; RETURN; END IF;
  INSERT INTO feature_usage_reservations (operation_id, user_id, feature, period, bucket_start)
    VALUES (p_operation_id, p_user_id, p_feature, p_period, bucket);
  RETURN QUERY SELECT true, used + pending + 1;
END $$;

-- The operation succeeded: count it. Returns false when the reservation is
-- unknown, expired or released.
SELECT pg_temp.bl_function('finalize_feature_usage', 'p_operation_id uuid', 'boolean');
CREATE OR REPLACE FUNCTION finalize_feature_usage(p_operation_id uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE r feature_usage_reservations%ROWTYPE; p profiles%ROWTYPE; usage jsonb; analytics_day date;
BEGIN
  SELECT * INTO r FROM feature_usage_reservations WHERE operation_id = p_operation_id;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Every lifecycle function takes the profile lock before the reservation lock.
  SELECT * INTO p FROM profiles WHERE id = r.user_id FOR UPDATE;
  SELECT * INTO r FROM feature_usage_reservations WHERE operation_id = p_operation_id FOR UPDATE;
  analytics_day := (r.created_at AT TIME ZONE 'UTC')::date;
  IF r.status = 'committed' THEN RETURN true; END IF;
  IF r.status <> 'pending' OR r.expires_at <= now() THEN
    UPDATE feature_usage_reservations
      SET status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END,
          finalized_at = COALESCE(finalized_at, now())
      WHERE operation_id = p_operation_id;
    RETURN false;
  END IF;
  IF r.period = 'daily' THEN
    IF p.last_request_date IS NOT NULL AND p.last_request_date > r.bucket_start THEN
      UPDATE feature_usage_reservations SET status = 'expired', finalized_at = now() WHERE operation_id = p_operation_id;
      RETURN false;
    END IF;
    usage := CASE WHEN p.last_request_date = r.bucket_start THEN COALESCE(p.daily_feature_usage, '{}') ELSE '{}' END;
    UPDATE profiles SET
      daily_feature_usage = jsonb_set(usage, ARRAY[r.feature], to_jsonb(COALESCE((usage ->> r.feature)::int, 0) + 1)),
      last_request_date = r.bucket_start,
      daily_ai_requests = CASE WHEN p.last_request_date = r.bucket_start THEN COALESCE(p.daily_ai_requests, 0) + 1 ELSE 1 END,
      total_ai_requests = COALESCE(p.total_ai_requests, 0) + 1
      WHERE id = r.user_id;
  ELSIF r.period = 'weekly' THEN
    IF p.week_start_date IS NOT NULL AND p.week_start_date > r.bucket_start THEN
      UPDATE feature_usage_reservations SET status = 'expired', finalized_at = now() WHERE operation_id = p_operation_id;
      RETURN false;
    END IF;
    usage := CASE WHEN p.week_start_date = r.bucket_start THEN COALESCE(p.weekly_feature_usage, '{}') ELSE '{}' END;
    UPDATE profiles SET
      weekly_feature_usage = jsonb_set(usage, ARRAY[r.feature], to_jsonb(COALESCE((usage ->> r.feature)::int, 0) + 1)),
      week_start_date = r.bucket_start
      WHERE id = r.user_id;
  ELSE
    usage := COALESCE(p.lifetime_feature_usage, '{}');
    UPDATE profiles SET
      lifetime_feature_usage = jsonb_set(usage, ARRAY[r.feature], to_jsonb(COALESCE((usage ->> r.feature)::int, 0) + 1))
      WHERE id = r.user_id;
  END IF;
  -- Reporting counts every successful operation per day, whatever bucket
  -- admitted it. A newer day is never rolled backward.
  IF r.period <> 'daily' THEN
    UPDATE profiles SET
      daily_feature_usage = jsonb_set(
        CASE WHEN last_request_date = analytics_day THEN COALESCE(daily_feature_usage, '{}') ELSE '{}' END,
        ARRAY[r.feature],
        to_jsonb(CASE WHEN last_request_date = analytics_day
                      THEN COALESCE((daily_feature_usage ->> r.feature)::int, 0) + 1 ELSE 1 END)),
      last_request_date = analytics_day,
      daily_ai_requests = CASE WHEN last_request_date = analytics_day THEN COALESCE(daily_ai_requests, 0) + 1 ELSE 1 END,
      total_ai_requests = COALESCE(total_ai_requests, 0) + 1
      WHERE id = r.user_id AND (last_request_date IS NULL OR last_request_date <= analytics_day);
    IF NOT FOUND THEN
      UPDATE profiles SET total_ai_requests = COALESCE(total_ai_requests, 0) + 1 WHERE id = r.user_id;
    END IF;
  END IF;
  UPDATE profiles SET monthly_ai_requests = CASE
    WHEN p.last_request_date IS NOT NULL
         AND date_trunc('month', p.last_request_date::timestamp) = date_trunc('month', analytics_day::timestamp)
      THEN COALESCE(p.monthly_ai_requests, 0) + 1 ELSE 1 END
    WHERE id = r.user_id;
  UPDATE feature_usage_reservations SET status = 'committed', finalized_at = now() WHERE operation_id = p_operation_id;
  RETURN true;
END $$;

-- The operation failed: give the unit back.
SELECT pg_temp.bl_function('release_feature_usage', 'p_operation_id uuid', 'boolean');
CREATE OR REPLACE FUNCTION release_feature_usage(p_operation_id uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE changed integer;
BEGIN
  UPDATE feature_usage_reservations SET status = 'released', finalized_at = now()
    WHERE operation_id = p_operation_id AND status = 'pending';
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed = 1 OR EXISTS (SELECT 1 FROM feature_usage_reservations
                                WHERE operation_id = p_operation_id AND status = 'released');
END $$;

-- ---- flashcard sessions ---------------------------------------------------

-- Record a finished flashcard study session: activity row, recent-activity
-- entry, daily goal progress, daily statistics, XP and the deck's last_reviewed,
-- all in one transaction. p_completion_id is chosen by the client; a repeat with
-- the same id returns duplicate = true and changes nothing.
-- Errors: 22023 invalid input / cards not in the deck, P0002 deck not found.
SELECT pg_temp.bl_function('complete_flashcard_session',
  'p_user_id uuid, p_deck_id uuid, p_card_ids uuid[], p_correct_answers integer, p_start_time timestamp with time zone, p_end_time timestamp with time zone, p_completion_id text, p_session_data jsonb',
  'TABLE(duplicate boolean, session_id uuid, points_earned integer)');
CREATE OR REPLACE FUNCTION complete_flashcard_session(
  p_user_id uuid, p_deck_id uuid, p_card_ids uuid[], p_correct_answers integer,
  p_start_time timestamptz, p_end_time timestamptz, p_completion_id text,
  p_session_data jsonb DEFAULT '{}'::jsonb
) RETURNS TABLE(duplicate boolean, session_id uuid, points_earned integer)
LANGUAGE plpgsql AS $$
DECLARE
  v_deck_name text; v_session_id uuid;
  v_total integer := COALESCE(array_length(p_card_ids, 1), 0);
  v_duration integer; v_score integer; v_points integer;
  v_today date := (p_end_time AT TIME ZONE 'UTC')::date;
BEGIN
  IF p_user_id IS NULL OR p_deck_id IS NULL OR p_start_time IS NULL OR p_end_time IS NULL
    OR p_correct_answers IS NULL OR p_completion_id IS NULL OR p_completion_id = '' OR length(p_completion_id) > 120
    OR v_total = 0 OR p_correct_answers < 0 OR p_correct_answers > v_total OR p_end_time < p_start_time THEN
    RAISE EXCEPTION 'invalid flashcard completion' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_completion_id, 0));
  SELECT s.id INTO v_session_id FROM user_study_sessions s
    WHERE s.user_id = p_user_id AND s.session_type = 'flashcard' AND s.metadata ->> 'completionId' = p_completion_id;
  IF FOUND THEN RETURN QUERY SELECT true, v_session_id, 0; RETURN; END IF;
  SELECT d.name INTO v_deck_name FROM flashcard_decks d WHERE d.id = p_deck_id AND d.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'deck not found' USING ERRCODE = 'P0002'; END IF;
  IF (SELECT count(DISTINCT c.id) FROM flashcards c WHERE c.deck_id = p_deck_id AND c.id = ANY(p_card_ids)) <> v_total THEN
    RAISE EXCEPTION 'reviewed cards do not belong to deck' USING ERRCODE = '22023';
  END IF;
  v_duration := round(extract(epoch FROM (p_end_time - p_start_time)) / 60.0);
  v_score := round((p_correct_answers::numeric / v_total) * 100);
  v_points := greatest(least(v_total, 50), 5);
  INSERT INTO user_study_sessions (user_id, session_type, content_id, content_title, start_time, end_time,
                                   duration_minutes, score, questions_answered, correct_answers, metadata)
  VALUES (p_user_id, 'flashcard', p_deck_id, COALESCE(v_deck_name, 'Flashcard Study Session'), p_start_time, p_end_time,
          v_duration, v_score, v_total, p_correct_answers,
          jsonb_build_object('deckId', p_deck_id, 'cardsReviewed', to_jsonb(p_card_ids),
                             'sessionData', COALESCE(p_session_data, '{}'), 'averageTime', v_duration::numeric / v_total,
                             'reviewType', 'session', 'completionId', p_completion_id))
  RETURNING id INTO v_session_id;
  INSERT INTO user_recent_activities (user_id, activity_type, title, description, icon, points_earned, metadata)
  VALUES (p_user_id, 'flashcard_session', COALESCE(v_deck_name, 'Flashcard Session'),
          format('Reviewed %s flashcards', v_total), 'albums', v_points,
          jsonb_build_object('deckId', p_deck_id, 'score', v_score, 'questionsAnswered', v_total,
                             'correctAnswers', p_correct_answers, 'duration', v_duration,
                             'sessionId', v_session_id, 'completionId', p_completion_id));
  INSERT INTO user_daily_goals AS g (user_id, goal_date, quiz_goal, flashcard_goal, chat_goal, file_goal, study_time_goal,
                                     flashcards_reviewed, study_time_minutes)
  VALUES (p_user_id, v_today, 1, 1, 1, 0, 0, v_total, greatest(v_duration, 0))
  ON CONFLICT (user_id, goal_date) DO UPDATE SET
    flashcards_reviewed = COALESCE(g.flashcards_reviewed, 0) + v_total,
    study_time_minutes  = COALESCE(g.study_time_minutes, 0) + greatest(v_duration, 0),
    is_completed = (COALESCE(g.quiz_completed, 0) >= COALESCE(g.quiz_goal, 1)
                    AND COALESCE(g.flashcards_reviewed, 0) + v_total >= COALESCE(g.flashcard_goal, 1)
                    AND COALESCE(g.chat_sessions, 0) >= COALESCE(g.chat_goal, 1)),
    updated_at = now();
  PERFORM update_user_daily_stats(p_user_id);
  PERFORM award_xp(p_user_id => p_user_id, p_amount => v_points, p_reason => 'Reviewed flashcard deck',
                   p_source_type => 'flashcard', p_source_id => v_session_id::text,
                   p_metadata => jsonb_build_object('sessionType', 'flashcard', 'score', v_score,
                                                    'completionId', p_completion_id));
  UPDATE flashcard_decks SET last_reviewed = p_end_time WHERE id = p_deck_id AND user_id = p_user_id;
  RETURN QUERY SELECT false, v_session_id, v_points;
END $$;

-- ---------------------------------------------------------------------------
-- 13. Views
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  -- per-link totals for the owner's statistics page
  IF to_regclass('public.share_analytics') IS NULL THEN
    CREATE VIEW share_analytics AS
      SELECT l.share_id,
             l.view_count,
             (SELECT count(DISTINCT COALESCE(e.user_id::text, e.session_id, e.ip_address))::integer
                FROM share_events e
               WHERE e.share_id = l.share_id AND e.event_type IN ('view', 'preview')) AS unique_views,
             l.import_count,
             CASE WHEN l.view_count > 0
                  THEN round(100.0 * l.import_count / l.view_count, 1)::double precision
                  ELSE 0 END AS conversion_rate
      FROM shareable_links l;
  END IF;
  -- per-link report totals for the moderation page
  IF to_regclass('public.share_report_counts') IS NULL THEN
    CREATE VIEW share_report_counts AS
      SELECT r.share_id,
             count(*)::integer AS report_count,
             count(DISTINCT r.reporter_id)::integer AS unique_reporters
      FROM content_reports r
      GROUP BY r.share_id;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 14. Access left over from the previous host's public API (no-op when the
--     roles do not exist). With row-level security off, nothing but the
--     server's own database user may keep access to these objects.
-- ---------------------------------------------------------------------------

DO $$
DECLARE v_role record; v_found boolean := false; r record;
BEGIN
  FOR v_role IN SELECT oid, rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') ORDER BY rolname LOOP
    v_found := true;
    BEGIN
      -- Only objects the role actually holds something on are touched, so
      -- applying this again leaves every access list as it is.
      FOR r IN
        SELECT c.oid::regclass AS obj, c.relkind FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
          AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = v_role.oid)
      LOOP
        EXECUTE format('REVOKE ALL ON %s %s FROM %I', CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.obj, v_role.rolname);
      END LOOP;
      FOR r IN
        SELECT p.oid::regprocedure AS obj, p.prokind FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = v_role.oid)
      LOOP
        EXECUTE format('REVOKE ALL ON %s %s FROM %I', CASE WHEN r.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, r.obj, v_role.rolname);
      END LOOP;
      -- what future tables, sequences and functions would be given
      FOR r IN
        SELECT d.defaclrole::regrole AS owner, d.defaclobjtype FROM pg_default_acl d
        WHERE d.defaclnamespace = 'public'::regnamespace AND d.defaclobjtype IN ('r', 'S', 'f')
          AND EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = v_role.oid)
      LOOP
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %s IN SCHEMA public REVOKE ALL ON %s FROM %I', r.owner,
                       CASE r.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' ELSE 'FUNCTIONS' END, v_role.rolname);
      END LOOP;
    EXCEPTION WHEN insufficient_privilege THEN
      PERFORM pg_temp.bl_note('host_role_access_not_revoked', jsonb_build_object('role', v_role.rolname, 'error', SQLERRM));
    END;
  END LOOP;
  -- Functions are executable by PUBLIC by default, which those roles inherit.
  -- The functions in this file run with the caller's rights, so a caller
  -- without table access gets nowhere; older SECURITY DEFINER functions that
  -- are still around would run with their owner's rights and are closed here.
  IF v_found THEN
    FOR r IN
      SELECT p.oid::regprocedure AS signature
      FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prokind = 'f'
        AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))
    LOOP
      BEGIN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', r.signature);
      EXCEPTION WHEN insufficient_privilege THEN
        PERFORM pg_temp.bl_note('host_role_access_not_revoked',
          jsonb_build_object('function', r.signature::text, 'error', SQLERRM));
      END;
    END LOOP;
  END IF;
END $$;

DROP FUNCTION pg_temp.bl_fk(text, text, text, text, text);
DROP FUNCTION pg_temp.bl_unique(text, text[]);
DROP FUNCTION pg_temp.bl_function(text, text, text);
DROP FUNCTION pg_temp.bl_text_column(text, text);
DROP FUNCTION pg_temp.bl_note(text, jsonb);

SELECT set_config('search_path', current_setting('brainlift.saved_search_path'), true),
       set_config('check_function_bodies', current_setting('brainlift.saved_check_function_bodies'), true);
