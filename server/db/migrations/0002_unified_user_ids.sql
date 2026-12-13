-- 0002_unified_user_ids.sql
--
-- One id per user.
--
-- Before this migration a user had two ids: the sign-in id in "user".id
-- (a random string for e-mail sign-ups, a UUID for Apple/Google sign-ups) and
-- the UUID their study data is stored under, linked through auth_id_mapping.
-- Afterwards "user".id IS that UUID for every user:
--
--   "user".id            the canonical UUID, as text (the sign-in library's column type)
--   "user".uid           the same value as uuid (generated), unique
--   profiles.id          = "user".uid, enforced by a foreign key
--   session."userId"     rewritten to the new id; tokens are not touched, so
--   account."userId"     everybody stays signed in
--
-- What it does, in order:
--   0. re-points foreign keys that referenced the old `users` table to profiles;
--   1. decides the canonical UUID of every user (rules below) and creates the
--      profile row when there is none;
--   2. rewrites "user".id and every column that holds it;
--   3. retires auth_id_mapping and the old `users` table (renamed legacy_*);
--   4. adds "user".uid, the id-format check and profiles.id -> "user"(uid);
--   5. turns admin_users into "user".role = 'admin' (table renamed legacy_admin_users);
--   6. validates foreign keys and reports rows that belong to no user.
--
-- Nothing is deleted except sessions/accounts whose user row does not exist,
-- and the sessions of an account that step 5 hands over to an administrator.
-- Every decision that is not a plain "mapping said so" is written to
-- migration_notes, and every changed id to legacy_user_ids (old id -> new id).
--
-- On a database that has no users, or whose ids are already canonical, each
-- step finds nothing to do.

SELECT set_config('brainlift.saved_search_path', current_setting('search_path'), true);
SET LOCAL search_path = public;

CREATE TABLE IF NOT EXISTS migration_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- wall-clock time, so notes written in one transaction keep their order
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Old sign-in id -> canonical id, for every user whose id this migration changed.
CREATE TABLE IF NOT EXISTS legacy_user_ids (
  old_id      text PRIMARY KEY,
  new_id      uuid NOT NULL,
  -- mapping | adopted_by_email | own_id | minted | conflict_new_id
  how         text NOT NULL,
  email       text,
  migrated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS legacy_user_ids_new_id_idx ON legacy_user_ids (new_id);

-- Same note twice (the file being applied again by hand) is recorded once.
CREATE OR REPLACE FUNCTION pg_temp.bl_note(p_kind text, p_detail jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.migration_notes (kind, detail)
  SELECT p_kind, p_detail
  WHERE NOT EXISTS (SELECT 1 FROM public.migration_notes n WHERE n.kind = p_kind AND n.detail = p_detail);
$$;

CREATE OR REPLACE FUNCTION pg_temp.bl_is_uuid(p_value text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_value ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
$$;

-- An empty profile for a user that has none. An older profiles table may
-- insist on a study level without offering a default; everywhere else the
-- column is left to its default (or empty, so the app asks on first use).
CREATE OR REPLACE FUNCTION pg_temp.bl_create_profile(p_id uuid, p_email text, p_name text, p_created timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'student_type'
      AND is_nullable = 'NO' AND column_default IS NULL
  ) THEN
    INSERT INTO public.profiles (id, email, full_name, student_type, created_at, updated_at)
    VALUES (p_id, p_email, p_name, 'high_school', COALESCE(p_created, now()), now());
  ELSE
    INSERT INTO public.profiles (id, email, full_name, created_at, updated_at)
    VALUES (p_id, p_email, p_name, COALESCE(p_created, now()), now());
  END IF;
END $$;

-- Whether this is the run that unifies the ids ("user".uid does not exist yet).
-- The findings in steps 1, 4 and 6 are written down by that run only; applied
-- again later, the file has nothing new to say.
SELECT set_config('brainlift.unifying', (NOT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'user' AND column_name = 'uid'))::text, true);

-- ---------------------------------------------------------------------------
-- 0. Cut the ties to the old users table
-- ---------------------------------------------------------------------------

-- Whatever pointed at users(id) points at profiles(id) from now on (the same
-- UUID). This comes first: profiles itself referenced users, which would stop
-- step 1 from creating the profiles that are missing. Its own link is replaced
-- by the one to "user" in step 4.
DO $$
DECLARE
  r record;
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    FOR r IN
      SELECT con.conname, rel.relname AS table_name, att.attname AS column_name, con.confdeltype,
             con.conrelid, att.atttypid
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
      WHERE con.contype = 'f' AND con.confrelid = 'public.users'::regclass
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.conrelid::regclass, r.conname);
      IF r.conrelid <> 'public.profiles'::regclass AND r.atttypid = 'uuid'::regtype AND NOT EXISTS (
        SELECT 1 FROM pg_constraint c2
        JOIN pg_attribute a2 ON a2.attrelid = c2.conrelid AND a2.attnum = c2.conkey[1]
        WHERE c2.contype = 'f' AND c2.conrelid = r.conrelid AND c2.confrelid = 'public.profiles'::regclass
          AND a2.attname = r.column_name
      ) THEN
        EXECUTE format(
          'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.profiles (id) ON DELETE %s NOT VALID',
          r.conrelid::regclass, r.table_name || '_' || r.column_name || '_fkey', r.column_name,
          CASE r.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END);
      END IF;
      PERFORM pg_temp.bl_note('foreign_key_repointed', jsonb_build_object(
        'table', r.table_name, 'column', r.column_name, 'constraint', r.conname,
        'was', 'users(id)', 'now', CASE WHEN r.conrelid = 'public.profiles'::regclass THEN '"user"(uid)' ELSE 'profiles(id)' END));
    END LOOP;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1 + 2. Decide every user's canonical id, then rewrite
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  r record;
  c record;
  v_new uuid;
  v_keeper text;
  v_rows bigint;
  v_total bigint;
  v_changed bigint;
  v_has_mapping boolean := to_regclass('public.auth_id_mapping') IS NOT NULL;
  v_has_users   boolean := to_regclass('public.users') IS NOT NULL;
  v_sql text;
BEGIN
  -- old_id is "user".id as it is now; new_id is what it becomes.
  CREATE TEMP TABLE bl_user_map (
    old_id text PRIMARY KEY,
    new_id uuid NOT NULL UNIQUE,
    how    text NOT NULL
  ) ON COMMIT DROP;

  -- Everybody the application already knows by UUID: profiles, plus rows of the
  -- old `users` table. These are what a user without a mapping can adopt.
  CREATE TEMP TABLE bl_known_people (
    id uuid PRIMARY KEY, email text, created_at timestamptz, in_users boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;
  INSERT INTO bl_known_people (id, email, created_at) SELECT p.id, p.email, p.created_at FROM profiles p;
  IF v_has_users THEN
    v_sql := format(
      'INSERT INTO bl_known_people (id, email, created_at, in_users)
       SELECT u.id::text::uuid, %s, %s, true FROM public.users u WHERE pg_temp.bl_is_uuid(u.id::text)
       ON CONFLICT (id) DO UPDATE SET in_users = true, email = COALESCE(bl_known_people.email, EXCLUDED.email)',
      CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                        AND table_name = 'users' AND column_name = 'email') THEN 'u.email::text' ELSE 'NULL::text' END,
      CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                        AND table_name = 'users' AND column_name = 'created_at') THEN 'u.created_at::timestamptz' ELSE 'NULL::timestamptz' END);
    EXECUTE v_sql;
  END IF;

  -- Rule 1: the id mapping wins. It is where the server has been storing this
  -- user's data. When two users are mapped to the same UUID the older account
  -- keeps it (and the data); the newer one gets a fresh UUID and an empty profile.
  IF v_has_mapping THEN
    FOR r IN EXECUTE
      'SELECT u.id::text AS id, u.email,
              (SELECT m.uuid::text::uuid FROM public.auth_id_mapping m
                WHERE m.better_auth_id = u.id::text AND m.uuid IS NOT NULL ORDER BY m.uuid::text LIMIT 1) AS target
       FROM "user" u ORDER BY u."createdAt" NULLS LAST, u.id::text'
    LOOP
      CONTINUE WHEN r.target IS NULL;
      SELECT m.old_id INTO v_keeper FROM bl_user_map m WHERE m.new_id = r.target;
      IF FOUND THEN
        v_new := gen_random_uuid();
        INSERT INTO bl_user_map VALUES (r.id, v_new, 'conflict_new_id');
        PERFORM pg_temp.bl_note('user_id_conflict', jsonb_build_object(
          'email', r.email, 'old_id', r.id, 'contested_id', r.target, 'kept_by_old_id', v_keeper, 'new_id', v_new,
          'explanation', 'two sign-in accounts were mapped to one id; the older account keeps it and its data, this one starts with an empty profile'));
      ELSE
        INSERT INTO bl_user_map VALUES (r.id, r.target, 'mapping');
      END IF;
    END LOOP;
  END IF;

  -- Rule 2: no mapping, but the id is a UUID that the application already has a
  -- row for (Apple/Google sign-ups are created that way).
  FOR r IN
    SELECT u.id::text AS id FROM "user" u
    WHERE NOT EXISTS (SELECT 1 FROM bl_user_map m WHERE m.old_id = u.id::text)
      AND pg_temp.bl_is_uuid(u.id::text)
      AND EXISTS (SELECT 1 FROM bl_known_people k WHERE k.id = u.id::text::uuid)
    ORDER BY u."createdAt" NULLS LAST, u.id::text
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM bl_user_map m WHERE m.new_id = r.id::uuid);
    INSERT INTO bl_user_map VALUES (r.id, r.id::uuid, 'own_id');
  END LOOP;

  -- Rule 3: no mapping and no row of their own: adopt the unclaimed person with
  -- the same e-mail address (what the server would have done on their next
  -- request). Exact matches are handed out first, then matches that differ only
  -- in letter case; among several candidates the old `users` row, then the oldest.
  FOR c IN SELECT * FROM (VALUES (true), (false)) AS pass(exact) ORDER BY pass.exact DESC LOOP
    FOR r IN
      SELECT u.id::text AS id, u.email FROM "user" u
      WHERE NOT EXISTS (SELECT 1 FROM bl_user_map m WHERE m.old_id = u.id::text) AND u.email IS NOT NULL
      ORDER BY u."createdAt" NULLS LAST, u.id::text
    LOOP
      SELECT k.id INTO v_new FROM bl_known_people k
      WHERE (CASE WHEN c.exact THEN k.email = r.email ELSE lower(k.email) = lower(r.email) END)
        AND NOT EXISTS (SELECT 1 FROM bl_user_map m WHERE m.new_id = k.id)
      ORDER BY k.in_users DESC, k.created_at NULLS LAST, k.id
      LIMIT 1;
      CONTINUE WHEN NOT FOUND;
      INSERT INTO bl_user_map VALUES (r.id, v_new, 'adopted_by_email');
      PERFORM pg_temp.bl_note('user_adopted_by_email', jsonb_build_object(
        'email', r.email, 'old_id', r.id, 'new_id', v_new, 'match', CASE WHEN c.exact THEN 'exact' ELSE 'case_insensitive' END,
        'explanation', 'the account had no id mapping; it now owns the existing data stored under this e-mail address'));
    END LOOP;
  END LOOP;

  -- Rule 4: whoever is left keeps their id when it is a free UUID, otherwise
  -- gets a new one.
  FOR r IN
    SELECT u.id::text AS id, u.email FROM "user" u
    WHERE NOT EXISTS (SELECT 1 FROM bl_user_map m WHERE m.old_id = u.id::text)
    ORDER BY u."createdAt" NULLS LAST, u.id::text
  LOOP
    IF pg_temp.bl_is_uuid(r.id) AND NOT EXISTS (SELECT 1 FROM bl_user_map m WHERE m.new_id = r.id::uuid) THEN
      INSERT INTO bl_user_map VALUES (r.id, r.id::uuid, 'own_id');
    ELSE
      v_new := gen_random_uuid();
      INSERT INTO bl_user_map VALUES (r.id, v_new, 'minted');
      PERFORM pg_temp.bl_note('user_id_minted', jsonb_build_object(
        'email', r.email, 'old_id', r.id, 'new_id', v_new,
        'explanation', 'the account had no id mapping and no existing data under its e-mail address'));
    END IF;
  END LOOP;

  SELECT count(*), count(*) FILTER (WHERE old_id <> new_id::text) INTO v_total, v_changed FROM bl_user_map;

  IF current_setting('brainlift.unifying')::boolean THEN
    -- Accounts whose e-mail addresses differ only in letter case stay separate
    -- users; they are listed so that someone can look at them.
    FOR r IN
      SELECT lower(u.email) AS email,
             jsonb_agg(jsonb_build_object('email', u.email, 'old_id', u.id::text, 'new_id', m.new_id)
                       ORDER BY u."createdAt" NULLS LAST, u.id::text) AS users
      FROM "user" u JOIN bl_user_map m ON m.old_id = u.id::text
      GROUP BY lower(u.email) HAVING count(*) > 1
    LOOP
      PERFORM pg_temp.bl_note('duplicate_email_letter_case', jsonb_build_object('email', r.email, 'users', r.users));
    END LOOP;

    -- Several profiles with one e-mail address: each stays where it is. The one a
    -- user ended up with is theirs; the others have no sign-in account.
    FOR r IN
      SELECT lower(p.email) AS email,
             jsonb_agg(jsonb_build_object('profile_id', p.id,
                                          'user_old_id', (SELECT m.old_id FROM bl_user_map m WHERE m.new_id = p.id))
                       ORDER BY p.created_at NULLS LAST, p.id) AS profiles
      FROM profiles p WHERE p.email IS NOT NULL
      GROUP BY lower(p.email) HAVING count(*) > 1
    LOOP
      PERFORM pg_temp.bl_note('duplicate_profile_email', jsonb_build_object('email', r.email, 'profiles', r.profiles));
    END LOOP;
  END IF;

  -- Every user has a profile under their canonical id.
  FOR r IN
    SELECT m.old_id, m.new_id, m.how, u.email, u.name, u."createdAt" AS created_at
    FROM bl_user_map m JOIN "user" u ON u.id::text = m.old_id
    WHERE NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = m.new_id)
    ORDER BY u."createdAt" NULLS LAST, m.old_id
  LOOP
    PERFORM pg_temp.bl_create_profile(r.new_id, r.email, r.name, r.created_at);
    PERFORM pg_temp.bl_note('profile_created', jsonb_build_object(
      'email', r.email, 'old_id', r.old_id, 'profile_id', r.new_id,
      'reason', CASE r.how WHEN 'mapping' THEN 'the id mapping pointed at a profile that did not exist'
                           WHEN 'conflict_new_id' THEN 'new id after an id conflict'
                           WHEN 'minted' THEN 'new id for an account without mapping'
                           ELSE 'the account had no profile' END));
  END LOOP;

  -- ---- rewrite -------------------------------------------------------------

  -- Sessions and sign-in methods of users that do not exist cannot be used by
  -- anybody. Apart from the sessions step 5 ends on purpose, they are the only
  -- rows this migration deletes.
  DELETE FROM session s WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id::text = s."userId");
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    PERFORM pg_temp.bl_note('orphaned_sessions_deleted', jsonb_build_object('rows', v_rows));
  END IF;
  DELETE FROM account a WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id::text = a."userId");
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    PERFORM pg_temp.bl_note('orphaned_accounts_deleted', jsonb_build_object('rows', v_rows));
  END IF;

  IF v_changed > 0 THEN
    -- Foreign keys onto "user"(id) are taken off while the ids change and put
    -- back exactly as they were.
    CREATE TEMP TABLE bl_user_fks ON COMMIT DROP AS
      SELECT con.conrelid::regclass::text AS tbl, con.conname, pg_get_constraintdef(con.oid) AS def,
             rel.relname AS table_name, att.attname AS column_name
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
      WHERE con.contype = 'f' AND con.confrelid = 'public."user"'::regclass AND array_length(con.conkey, 1) = 1
        AND rel.relnamespace = 'public'::regnamespace
        AND con.confkey[1] = (SELECT a.attnum FROM pg_attribute a
                               WHERE a.attrelid = 'public."user"'::regclass AND a.attname = 'id');
    FOR r IN SELECT * FROM bl_user_fks LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    END LOOP;

    -- Every text column that holds a sign-in id: the ones the keys above came
    -- from, session/account, pending verification values (password resets store
    -- the user id), and any other text column named like a user id. Each column
    -- is rewritten once, from its old value.
    FOR r IN
      SELECT DISTINCT t.table_name, t.column_name FROM (
        SELECT table_name, column_name FROM bl_user_fks
        UNION ALL SELECT * FROM (VALUES ('session', 'userId'), ('account', 'userId'), ('account', 'accountId'),
                                        ('verification', 'value')) AS fixed(table_name, column_name)
        UNION ALL
        SELECT col.table_name::text, col.column_name::text
        FROM information_schema.columns col
        JOIN information_schema.tables tab
          ON tab.table_schema = col.table_schema AND tab.table_name = col.table_name AND tab.table_type = 'BASE TABLE'
        WHERE col.table_schema = 'public'
          AND col.data_type IN ('text', 'character varying')
          AND col.is_generated = 'NEVER'
          AND col.column_name ~* '^(.*_)?user_?id$'
          AND col.table_name NOT IN ('user', 'auth_id_mapping', 'legacy_auth_id_mapping', 'legacy_user_ids', 'migration_notes')
      ) t
      ORDER BY 1, 2
    LOOP
      EXECUTE format(
        'UPDATE public.%I t SET %I = m.new_id::text FROM bl_user_map m WHERE t.%I = m.old_id AND m.old_id <> m.new_id::text',
        r.table_name, r.column_name, r.column_name);
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows > 0 AND NOT (r.table_name IN ('session', 'account') AND r.column_name = 'userId') THEN
        PERFORM pg_temp.bl_note('user_id_column_rewritten', jsonb_build_object(
          'table', r.table_name, 'column', r.column_name, 'rows', v_rows));
      END IF;
    END LOOP;

    -- A UUID sign-in id that was mapped to a different UUID: a few code paths
    -- (push tokens, notification settings) stored rows under the sign-in id
    -- itself. Move them to the canonical id, unless that UUID is another user's
    -- canonical id.
    FOR r IN
      SELECT rel.relname AS table_name, att.attname AS column_name
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
      WHERE con.contype = 'f' AND con.confrelid = 'public.profiles'::regclass AND array_length(con.conkey, 1) = 1
        AND att.atttypid = 'uuid'::regtype
      ORDER BY 1, 2
    LOOP
      BEGIN
        EXECUTE format(
          'UPDATE public.%I t SET %I = m.new_id FROM bl_user_map m
            WHERE pg_temp.bl_is_uuid(m.old_id) AND m.old_id::uuid <> m.new_id AND t.%I = m.old_id::uuid
              AND NOT EXISTS (SELECT 1 FROM bl_user_map x WHERE x.new_id = m.old_id::uuid)',
          r.table_name, r.column_name, r.column_name);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
          PERFORM pg_temp.bl_note('rows_moved_to_canonical_id', jsonb_build_object(
            'table', r.table_name, 'column', r.column_name, 'rows', v_rows));
        END IF;
      EXCEPTION WHEN unique_violation THEN
        PERFORM pg_temp.bl_note('rows_not_moved_to_canonical_id', jsonb_build_object(
          'table', r.table_name, 'column', r.column_name, 'error', SQLERRM,
          'explanation', 'the user already has such a row under the canonical id; the rows under the old sign-in id were left in place'));
      END;
    END LOOP;

    -- "user".id itself. Two steps, because a new id may equal an id another row
    -- is about to give up and the primary key is checked row by row.
    UPDATE "user" u SET id = 'migrating:' || m.new_id::text
      FROM bl_user_map m WHERE u.id::text = m.old_id AND m.old_id <> m.new_id::text;
    UPDATE "user" u SET id = substr(u.id, length('migrating:') + 1) WHERE u.id LIKE 'migrating:%';

    FOR r IN SELECT * FROM bl_user_fks LOOP
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.tbl, r.conname, r.def);
    END LOOP;

    INSERT INTO legacy_user_ids (old_id, new_id, how, email)
    SELECT m.old_id, m.new_id, m.how, u.email
    FROM bl_user_map m JOIN "user" u ON u.id = m.new_id::text
    WHERE m.old_id <> m.new_id::text
    ON CONFLICT (old_id) DO NOTHING;

    PERFORM pg_temp.bl_note('user_ids_unified', jsonb_build_object(
      'users', v_total, 'ids_changed', v_changed, 'ids_already_canonical', v_total - v_changed,
      'by_rule', (SELECT jsonb_object_agg(how, n) FROM (SELECT how, count(*) AS n FROM bl_user_map
                                                        WHERE old_id <> new_id::text GROUP BY how) s)));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Retire the id mapping and the old users table
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  r record;
  v_target regclass;
  v_name text;
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    IF to_regclass('public.legacy_users') IS NULL THEN
      ALTER TABLE users RENAME TO legacy_users;
    ELSE
      PERFORM pg_temp.bl_note('legacy_table_not_renamed', jsonb_build_object('table', 'users', 'reason', 'legacy_users already exists'));
    END IF;
  END IF;

  -- 0001 had to pick a second name where the usual one was taken by a key onto
  -- users(id); the usual name is free now.
  FOR r IN
    SELECT con.conname, rel.relname AS table_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public' AND con.conname LIKE '%\_fkey\_p'
  LOOP
    v_name := left(r.conname, length(r.conname) - 2);
    v_target := ('public.' || quote_ident(r.table_name))::regclass;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = v_target AND c.conname = v_name) THEN
      EXECUTE format('ALTER TABLE public.%I RENAME CONSTRAINT %I TO %I', r.table_name, r.conname, v_name);
    END IF;
  END LOOP;

  IF to_regclass('public.auth_id_mapping') IS NOT NULL THEN
    IF to_regclass('public.legacy_auth_id_mapping') IS NULL THEN
      ALTER TABLE auth_id_mapping RENAME TO legacy_auth_id_mapping;
    ELSE
      PERFORM pg_temp.bl_note('legacy_table_not_renamed', jsonb_build_object('table', 'auth_id_mapping', 'reason', 'legacy_auth_id_mapping already exists'));
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. The id is a UUID from now on, and profiles hang off it
-- ---------------------------------------------------------------------------

ALTER TABLE "user" ADD COLUMN IF NOT EXISTS uid uuid GENERATED ALWAYS AS ((id)::uuid) STORED;
CREATE UNIQUE INDEX IF NOT EXISTS user_uid_key ON "user" (uid);

DO $$
DECLARE v_missing bigint; v_fk text;
BEGIN
  -- lower-case, hyphenated: the form uuid columns print, so "user".id can be
  -- compared with profiles.id::text and friends
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public."user"'::regclass AND conname = 'user_id_canonical_uuid') THEN
    ALTER TABLE "user" ADD CONSTRAINT user_id_canonical_uuid CHECK (id = ((id)::uuid)::text);
  END IF;

  SELECT conname INTO v_fk FROM pg_constraint
  WHERE contype = 'f' AND conrelid = 'public.profiles'::regclass AND confrelid = 'public."user"'::regclass;
  IF NOT FOUND THEN
    v_fk := 'profiles_id_fkey';
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass AND conname = v_fk) THEN
      v_fk := 'profiles_id_user_fkey';
    END IF;
    EXECUTE format('ALTER TABLE profiles ADD CONSTRAINT %I FOREIGN KEY (id) REFERENCES "user" (uid) ON DELETE CASCADE NOT VALID', v_fk);
  END IF;
  -- Profiles left over from before the current sign-in system have no "user"
  -- row. They and their data are kept; the key then stays unvalidated (it is
  -- still enforced for every new or changed profile).
  SELECT count(*) INTO v_missing FROM profiles p WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.uid = p.id);
  IF v_missing = 0 THEN
    EXECUTE format('ALTER TABLE profiles VALIDATE CONSTRAINT %I', v_fk);
  ELSIF current_setting('brainlift.unifying')::boolean THEN
    PERFORM pg_temp.bl_note('profiles_without_user', jsonb_build_object(
      'profiles', v_missing,
      'sample_profile_ids', (SELECT jsonb_agg(s.id) FROM (
          SELECT p.id FROM profiles p WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.uid = p.id)
          ORDER BY p.id LIMIT 20) s),
      'explanation', 'kept with all their data; nobody can sign in to them'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Administrators are users with role = 'admin'
-- ---------------------------------------------------------------------------

-- Each active admin_users entry becomes the role of one user account, found by
-- e-mail address:
--   * the account's address is verified  -> it gets the role, nothing else changes;
--   * the address is not verified        -> it gets the role, its password is
--     replaced by the admin's own (admin_users.password_hash) and its sessions
--     are deleted, so only someone who knows the admin password can use it;
--   * there is no such account           -> one is created with the admin's password.
-- This runs once: afterwards the table is called legacy_admin_users and this
-- block has nothing to read.
DO $$
DECLARE
  r record;
  v_user record;
  v_matches integer;
  v_new uuid;
  v_rows bigint;
  v_credential text;
  v_has_col jsonb;
BEGIN
  IF to_regclass('public.admin_users') IS NOT NULL THEN
    SELECT jsonb_object_agg(column_name, true) INTO v_has_col
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'admin_users';

    FOR r IN EXECUTE format(
      'SELECT a.id::text AS id, a.email::text AS email, %s AS name, %s AS password_hash, %s AS is_active, %s AS created_at
       FROM public.admin_users a WHERE a.email IS NOT NULL ORDER BY 6 NULLS LAST, 2, 1',
      CASE WHEN v_has_col ? 'name' THEN 'a.name::text' ELSE 'NULL::text' END,
      CASE WHEN v_has_col ? 'password_hash' THEN 'a.password_hash::text' ELSE 'NULL::text' END,
      CASE WHEN v_has_col ? 'is_active' THEN 'COALESCE(a.is_active, true)' ELSE 'true' END,
      CASE WHEN v_has_col ? 'created_at' THEN 'a.created_at::timestamptz' ELSE 'NULL::timestamptz' END)
    LOOP
      IF NOT r.is_active THEN
        PERFORM pg_temp.bl_note('admin_not_carried_over', jsonb_build_object('email', r.email, 'reason', 'the admin account was inactive'));
        CONTINUE;
      END IF;

      SELECT count(*) INTO v_matches FROM "user" u WHERE lower(u.email) = lower(r.email);
      SELECT u.id, u.email, u."emailVerified" AS email_verified, u.role INTO v_user
      FROM "user" u WHERE lower(u.email) = lower(r.email)
      -- when several accounts differ only in letter case, one whose address is confirmed wins
      ORDER BY COALESCE(u."emailVerified", false) DESC, (u.email = r.email) DESC, u."createdAt" NULLS LAST, u.id LIMIT 1;

      IF FOUND AND COALESCE(v_user.email_verified, false) THEN
        -- The address is confirmed to belong to the account holder: the admin
        -- signs in with that account as it is.
        UPDATE "user" SET role = 'admin' WHERE id = v_user.id AND role IS DISTINCT FROM 'admin';
        PERFORM pg_temp.bl_note('admin_role_granted', jsonb_build_object(
          'email', r.email, 'user_id', v_user.id, 'user_email', v_user.email,
          'user_email_verified', true, 'accounts_with_this_email', v_matches,
          'explanation', 'the address of this user account is verified; the admin signs in with it as before (its own password or provider)'));
      ELSIF FOUND AND (r.password_hash IS NULL OR r.password_hash = '') THEN
        -- Unconfirmed address and no admin password to hand the account over
        -- with: there is no proof that the account belongs to the admin.
        PERFORM pg_temp.bl_note('admin_not_carried_over', jsonb_build_object(
          'email', r.email, 'user_id', v_user.id, 'user_email', v_user.email,
          'reason', 'the matching user account has an unverified address and the admin entry has no password; grant the role by hand once you know whose account it is'));
      ELSIF FOUND THEN
        -- Sign-up does not confirm addresses, so anyone could have registered an
        -- account under the admin's address. The admin password is the only
        -- proof of being that admin: the account gets the role, but from now on
        -- it opens with the admin password only, and whoever is signed in to it
        -- is signed out.
        UPDATE "user" SET role = 'admin' WHERE id = v_user.id AND role IS DISTINCT FROM 'admin';
        UPDATE account SET password = r.password_hash, "updatedAt" = now()
          WHERE "userId" = v_user.id AND "providerId" = 'credential';
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
          INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
          VALUES (gen_random_uuid()::text, v_user.id, 'credential', v_user.id, r.password_hash, now(), now());
        END IF;
        v_credential := CASE WHEN v_rows = 0 THEN 'created' ELSE 'replaced' END;
        DELETE FROM session WHERE "userId" = v_user.id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        PERFORM pg_temp.bl_note('admin_password_replaced', jsonb_build_object(
          'email', r.email, 'user_id', v_user.id, 'user_email', v_user.email,
          'accounts_with_this_email', v_matches, 'password_sign_in', v_credential, 'sessions_deleted', v_rows,
          'other_sign_in_methods', (SELECT COALESCE(jsonb_agg(DISTINCT a."providerId"), '[]'::jsonb) FROM account a
                                     WHERE a."userId" = v_user.id AND a."providerId" <> 'credential'),
          'explanation', 'the address of this user account is not verified; the account now signs in with the admin-dashboard password, its previous password no longer works, and it was signed out once'));
      ELSE
        -- No user account yet: create one that keeps the admin's password.
        v_new := CASE
          WHEN pg_temp.bl_is_uuid(r.id)
               AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.uid = r.id::uuid)
               AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = r.id::uuid)
            THEN r.id::uuid
          ELSE gen_random_uuid() END;
        -- sign-in looks addresses up in lower case
        INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", role)
        VALUES (v_new::text, COALESCE(NULLIF(r.name, ''), r.email), lower(r.email), false,
                COALESCE(r.created_at, now()), now(), 'admin');
        PERFORM pg_temp.bl_create_profile(v_new, lower(r.email), COALESCE(NULLIF(r.name, ''), r.email), r.created_at);
        IF r.password_hash IS NOT NULL AND r.password_hash <> '' THEN
          INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
          VALUES (gen_random_uuid()::text, v_new::text, 'credential', v_new::text, r.password_hash, now(), now());
        END IF;
        PERFORM pg_temp.bl_note('admin_user_created', jsonb_build_object(
          'email', lower(r.email), 'user_id', v_new,
          'password', CASE WHEN r.password_hash IS NOT NULL AND r.password_hash <> ''
                           THEN 'carried over (same password as before)' ELSE 'none: use "forgot password"' END));
      END IF;
    END LOOP;

    IF to_regclass('public.legacy_admin_users') IS NULL THEN
      ALTER TABLE admin_users RENAME TO legacy_admin_users;
    ELSE
      PERFORM pg_temp.bl_note('legacy_table_not_renamed', jsonb_build_object('table', 'admin_users', 'reason', 'legacy_admin_users already exists'));
    END IF;
  END IF;

  -- Only two roles exist. Anything else was never honoured and becomes 'user'.
  FOR r IN
    SELECT COALESCE(u.role, '(none)') AS role, count(*) AS n FROM "user" u
    WHERE u.role IS NULL OR u.role NOT IN ('admin', 'user') GROUP BY 1 ORDER BY 1
  LOOP
    PERFORM pg_temp.bl_note('role_normalised', jsonb_build_object('was', r.role, 'now', 'user', 'users', r.n));
  END LOOP;
  UPDATE "user" SET role = 'user' WHERE role IS NULL OR role NOT IN ('admin', 'user');

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public."user"'::regclass AND conname = 'user_role_check') THEN
    ALTER TABLE "user" ADD CONSTRAINT user_role_check CHECK (role IN ('admin', 'user'));
  END IF;
END $$;
ALTER TABLE "user" ALTER COLUMN role SET DEFAULT 'user';
CREATE INDEX IF NOT EXISTS user_role_admin_idx ON "user" (role) WHERE role = 'admin';

-- ---------------------------------------------------------------------------
-- 6. Validate what can be validated; report rows that belong to no user
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  r record;
  v_rows bigint;
BEGIN
  -- Keys that 0001 (or step 4) had to leave unvalidated may hold now that
  -- missing profiles exist.
  FOR r IN
    SELECT con.conname, rel.relname AS table_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
    WHERE con.contype = 'f' AND NOT con.convalidated AND n.nspname = 'public'
      AND NOT (rel.relname = 'profiles' AND con.confrelid = 'public."user"'::regclass)
    ORDER BY 2, 1
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', r.table_name, r.conname);
    EXCEPTION WHEN foreign_key_violation THEN
      NULL; -- reported below, per table
    END;
  END LOOP;

  -- Rows whose owner has no sign-in account (no profile at all, or a profile
  -- without a user). They are never deleted here.
  IF NOT current_setting('brainlift.unifying')::boolean THEN RETURN; END IF;
  FOR r IN
    SELECT rel.relname AS table_name, att.attname AS column_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
    WHERE con.contype = 'f' AND con.confrelid = 'public.profiles'::regclass AND array_length(con.conkey, 1) = 1
    ORDER BY 1, 2
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM public.%I t WHERE t.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.uid = t.%I)',
      r.table_name, r.column_name, r.column_name) INTO v_rows;
    IF v_rows > 0 THEN
      PERFORM pg_temp.bl_note('rows_without_user', jsonb_build_object(
        'table', r.table_name, 'column', r.column_name, 'rows', v_rows,
        'explanation', 'kept as they are; their owner has no sign-in account'));
    END IF;
  END LOOP;
END $$;

DROP FUNCTION pg_temp.bl_note(text, jsonb);
DROP FUNCTION pg_temp.bl_is_uuid(text);
DROP FUNCTION pg_temp.bl_create_profile(uuid, text, text, timestamptz);

SELECT set_config('search_path', current_setting('brainlift.saved_search_path'), true);
