/**
 * A database as the previous host left it, for testing the upgrade path.
 *
 * `buildLegacyDatabase(pool)` turns an EMPTY database into an old-style one:
 * the sign-in tables with random (non-UUID) ids, the `auth_id_mapping` table
 * that linked them to the UUIDs the study data is stored under, the old
 * `users` and `admin_users` tables, host leftovers (an `auth` schema with
 * foreign keys into it, row-level-security policies calling `auth.uid()`,
 * grants to the host's API roles, SECURITY DEFINER functions with older
 * signatures), and study data. The people in it cover every awkward case the
 * id migration has to decide; `PEOPLE` documents each one.
 *
 * `snapshotDatabase(pool)` captures every table's contents and the catalog so
 * a test can assert that something changed nothing at all.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { ensureTestDatabaseRoles } from './databaseRoles.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Run one of server/scripts/*.js the way `npm run` does, as a separate process.
 * Always pass `--url`: the environment's own DATABASE_URL is blanked so a test
 * can never reach a real database by accident.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runScript(name, args = []) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(serverDir, 'scripts', name), ...args],
      { cwd: serverDir, env: { ...process.env, DATABASE_URL: '', DATABASE_SSL: 'disable' }, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }),
    );
  });
}

const day = (n) => new Date(Date.UTC(2025, 0, 1 + n, 12, 0, 0)).toISOString();

/**
 * authId: "user".id before the upgrade. dataId: the UUID the person's study
 * data is stored under (what "user".id must become), or null when the upgrade
 * has to pick a new one.
 */
export const PEOPLE = {
  // Ordinary e-mail sign-up: random sign-in id, mapping to the UUID of her data. Also listed in admin_users;
  // her address is VERIFIED, so she becomes an admin and keeps her own password and sessions.
  alice: { authId: 'k3J9xQ2mZ7pLr8Tn4VbW6yHs1DcF0aGe', email: 'alice@example.com', dataId: '11111111-1111-4111-8111-111111111111', created: day(1), mapped: true, verified: true },
  // Apple sign-up: the sign-in id already is the UUID. Listed in admin_users as INACTIVE.
  bob: { authId: '22222222-2222-4222-8222-222222222222', email: 'bob@example.com', dataId: '22222222-2222-4222-8222-222222222222', created: day(2), mapped: true },
  // No mapping; her data sits under an old `users`/profiles row whose e-mail differs in letter case.
  carol: { authId: 'Qw8ErT5yUi2oPa7sDf4gHj1kLz9xCv6b', email: 'carol@example.com', legacyEmail: 'Carol@Example.com', dataId: '33333333-3333-4333-8333-333333333333', created: day(3), mapped: false },
  // No mapping, no data anywhere: needs a new UUID and a profile. Listed in admin_users as "Dave@Example.com";
  // his address is NOT verified, so the account is handed to whoever knows the admin password: the
  // password hash is replaced by the admin one and both of his sessions are ended.
  dave: { authId: 'Zx1Cv2Bn3Mq4We5Rt6Yu7Io8Pa9Sd0Fg', email: 'dave@example.com', dataId: null, created: day(4), mapped: false },
  // Mapping points at a profile that does not exist. Her "user".role is already 'admin'.
  erin: { authId: 'Lm0Nb9Vc8Xz7As6Df5Gh4Jk3Lp2Oi1Uy', email: 'erin@example.com', dataId: '55555555-5555-4555-8555-555555555555', created: day(5), mapped: true, role: 'admin', noProfile: true },
  // Two sign-in accounts mapped to ONE UUID: the older (frank) keeps it, the newer gets a fresh one.
  frank: { authId: 'Fr4nkA1b2C3d4E5f6G7h8I9j0K1l2M3n', email: 'frank@example.com', dataId: '66666666-6666-4666-8666-666666666666', created: day(6), mapped: true },
  frankTwo: { authId: 'Fr4nkB9z8Y7x6W5v4U3t2S1r0Q9p8O7n', email: 'frank.second@example.com', dataId: null, contestedId: '66666666-6666-4666-8666-666666666666', created: day(7), mapped: true, noProfile: true },
  // Two profiles with her e-mail; the mapping names the first. The second stays as it is.
  gina: { authId: 'G1naH2jK3lM4nB5vC6xZ7aS8dF9gH0jK', email: 'gina@example.com', dataId: '77777777-7777-4777-8777-777777777771', created: day(8), mapped: true },
  // Two sign-in accounts whose e-mails differ only in letter case.
  henry: { authId: 'H3nryAa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9', email: 'henry@example.com', dataId: '88888888-8888-4888-8888-888888888888', created: day(9), mapped: true },
  henryUpper: { authId: 'H3nryZz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1', email: 'Henry@Example.com', dataId: null, created: day(10), mapped: false },
  // UUID sign-in id that is mapped to a DIFFERENT UUID; a push token was stored under the sign-in id.
  ivy: { authId: '99999999-9999-4999-8999-999999999999', email: 'ivy@example.com', dataId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', created: day(11), mapped: true },
  // UUID sign-in id with a profile of its own and no mapping. Role is a value that never meant anything.
  zoe: { authId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'zoe@example.com', dataId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', created: day(12), mapped: false, role: 'superuser' },
  // Role column is NULL.
  nora: { authId: 'N0raQ1w2E3r4T5y6U7i8O9p0A1s2D3f4', email: 'nora@example.com', dataId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', created: day(13), mapped: true, role: null },
};

export const GINA_SECOND_PROFILE = '77777777-7777-4777-8777-777777777772';
// In `users` and profiles, with study data, but without a sign-in account.
export const KATE = { dataId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', email: 'kate@example.com' };
// Only a row in `users` (no profile, no sign-in account); owns a quiz.
export const LEO = { dataId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', email: 'leo@example.com' };
// A quiz attempt recorded under a UUID that exists nowhere else.
export const NOBODY = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

export const ADMINS = {
  alice: { email: 'alice@example.com', password: 'alice-admin-pass', active: true },
  root: { id: 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0', email: 'Root@Example.com', password: 'root-admin-pass', active: true },
  bob: { email: 'bob@example.com', password: 'bob-admin-pass', active: false },
  dave: { email: 'Dave@Example.com', password: 'dave-admin-pass', active: true },
};

/** The person whose account switches to the admin-dashboard password (unverified address in admin_users). */
export const ADMIN_PASSWORD_REPLACED = 'dave';

/** `SELECT email FROM "user" WHERE role = 'admin'` after the upgrade. */
export const EXPECTED_ADMIN_EMAILS = ['alice@example.com', 'dave@example.com', 'erin@example.com', 'root@example.com'];

export const STUDY_TABLES = [
  'folders', 'files', 'file_chunks', 'flashcard_decks', 'flashcards', 'quizzes', 'quiz_attempts',
  'study_sessions', 'chat_conversations', 'xp_transactions', 'user_study_sessions', 'user_daily_goals',
];

const SCHEMA = `
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, created_at timestamptz DEFAULT now());
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  -- sign-in tables as an early version of the sign-in library created them
  CREATE TABLE "user" (
    id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
    "emailVerified" boolean NOT NULL DEFAULT false, image text,
    "createdAt" timestamp NOT NULL DEFAULT now(), "updatedAt" timestamp NOT NULL DEFAULT now(),
    role text, metadata jsonb
  );
  CREATE TABLE session (
    id text PRIMARY KEY, "expiresAt" timestamp NOT NULL, token text NOT NULL UNIQUE,
    "createdAt" timestamp NOT NULL DEFAULT now(), "updatedAt" timestamp NOT NULL DEFAULT now(),
    "ipAddress" text, "userAgent" text, "userId" text NOT NULL
  );
  CREATE TABLE account (
    id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL,
    "userId" text NOT NULL,
    "accessToken" text, "refreshToken" text, "idToken" text,
    "accessTokenExpiresAt" timestamp, "refreshTokenExpiresAt" timestamp, scope text, password text,
    "createdAt" timestamp NOT NULL DEFAULT now(), "updatedAt" timestamp NOT NULL DEFAULT now()
  );
  CREATE TABLE verification (
    id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamp NOT NULL,
    "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp DEFAULT now()
  );

  -- no UNIQUE on uuid: that is how two accounts ended up on one id
  CREATE TABLE auth_id_mapping (better_auth_id text PRIMARY KEY, uuid uuid NOT NULL, created_at timestamptz DEFAULT now());

  CREATE TABLE users (
    id uuid PRIMARY KEY, email text, hashed_password text,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
  );
  CREATE TABLE profiles (
    id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    email text, full_name text, avatar_url text,
    student_type text NOT NULL DEFAULT 'high_school'
      CONSTRAINT profiles_student_type_check CHECK (student_type IN ('elementary', 'middle_school', 'high_school', 'college', 'adult')),
    preferences jsonb DEFAULT '{}', subscription_tier text DEFAULT 'free',
    total_xp integer DEFAULT 0, current_level integer DEFAULT 1, level_name text DEFAULT 'Curious Learner',
    daily_feature_usage jsonb DEFAULT '{}', last_request_date date,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
  );
  CREATE TABLE admin_users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL UNIQUE, password_hash text NOT NULL,
    name text, is_active boolean DEFAULT true, last_login timestamptz, created_at timestamptz DEFAULT now()
  );

  CREATE TABLE folders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL DEFAULT auth.uid(),
    name text NOT NULL, parent_folder_id uuid REFERENCES folders (id) ON DELETE CASCADE, created_at timestamptz DEFAULT now()
  );
  CREATE TABLE files (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name text NOT NULL, size bigint, type text, path text, folder_id uuid REFERENCES folders (id) ON DELETE SET NULL,
    uploaded_at timestamptz DEFAULT now()
  );
  CREATE TABLE file_chunks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_id uuid NOT NULL REFERENCES files (id) ON DELETE CASCADE,
    chunk_index integer NOT NULL, content text, metadata jsonb
  );
  CREATE TABLE flashcard_decks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
    file_id uuid, name text NOT NULL, file_name text, created_at timestamptz DEFAULT now(), last_reviewed timestamptz
  );
  CREATE TABLE flashcards (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), deck_id uuid NOT NULL REFERENCES flashcard_decks (id) ON DELETE CASCADE,
    question text NOT NULL, answer text NOT NULL, citation text, next_due timestamptz DEFAULT now(),
    ease_factor numeric(4,2) DEFAULT 2.5, "interval" integer DEFAULT 1, repetitions integer DEFAULT 0,
    last_reviewed timestamptz, created_at timestamptz DEFAULT now()
  );
  CREATE TABLE quizzes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    title text NOT NULL, description text, source_type text, source_data jsonb, questions jsonb DEFAULT '[]',
    question_count integer DEFAULT 0, tags jsonb DEFAULT '[]', category text, difficulty text, created_at timestamptz DEFAULT now()
  );
  CREATE TABLE quiz_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quiz_id uuid NOT NULL REFERENCES quizzes (id) ON DELETE CASCADE,
    user_id uuid NOT NULL, score numeric(5,2), total_questions integer, answers jsonb, time_spent integer,
    completed_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now()
  );
  CREATE TABLE study_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
    title text, subject text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
  );
  CREATE TABLE chat_conversations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, session_id uuid, message_id uuid,
    role text NOT NULL, content text, created_at timestamptz DEFAULT now()
  );
  CREATE TABLE xp_transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    amount integer NOT NULL, reason text, source_type text, source_id uuid, metadata jsonb, created_at timestamptz DEFAULT now()
  );
  CREATE TABLE user_study_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
    session_type text NOT NULL, content_id uuid, content_title text, start_time timestamptz DEFAULT now(), end_time timestamptz,
    duration_minutes integer, score decimal(5,2), questions_answered integer, correct_answers integer,
    metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now()
  );
  CREATE TABLE user_daily_goals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
    goal_date date NOT NULL, quiz_goal integer DEFAULT 1, flashcard_goal integer DEFAULT 10, chat_goal integer DEFAULT 1,
    quiz_completed integer DEFAULT 0, flashcards_reviewed integer DEFAULT 0, chat_sessions integer DEFAULT 0,
    is_completed boolean DEFAULT false, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
    UNIQUE (user_id, goal_date)
  );
  CREATE TABLE push_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, token text NOT NULL UNIQUE,
    device_type text, device_info jsonb, is_active boolean DEFAULT true, last_used_at timestamptz,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
  );
  CREATE TABLE notification_preferences (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL UNIQUE REFERENCES auth.users (id) ON DELETE CASCADE,
    enabled boolean DEFAULT true, daily_reminder boolean DEFAULT true, daily_reminder_time time DEFAULT '09:00:00'
  );
  CREATE TABLE user_blocklist (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id),
    blocked_user_id uuid NOT NULL REFERENCES auth.users (id), reason text, blocked_at timestamptz DEFAULT now(),
    UNIQUE (user_id, blocked_user_id)
  );

  -- row-level security written for the host's API
  ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
  ALTER TABLE files ENABLE ROW LEVEL SECURITY;
  ALTER TABLE flashcard_decks ENABLE ROW LEVEL SECURITY;
  ALTER TABLE flashcards ENABLE ROW LEVEL SECURITY;
  ALTER TABLE quizzes ENABLE ROW LEVEL SECURITY;
  ALTER TABLE quizzes FORCE ROW LEVEL SECURITY;
  ALTER TABLE user_daily_goals ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "Users can view own profile" ON profiles FOR SELECT USING (auth.uid() = id);
  CREATE POLICY "Users can update own profile" ON profiles FOR UPDATE USING (auth.uid() = id);
  CREATE POLICY "Users can manage own files" ON files FOR ALL USING (auth.uid() = user_id);
  CREATE POLICY "Users can manage own decks" ON flashcard_decks FOR ALL USING (auth.uid() = user_id);
  CREATE POLICY "Users can manage own cards" ON flashcards FOR ALL
    USING (EXISTS (SELECT 1 FROM flashcard_decks d WHERE d.id = deck_id AND d.user_id = auth.uid()));
  CREATE POLICY "Users can access own daily goals" ON user_daily_goals FOR ALL USING (auth.uid() = user_id);

  -- functions with older signatures / result types
  CREATE FUNCTION award_xp(p_user_id uuid, p_amount integer, p_reason text, p_source_type text,
                           p_source_id uuid DEFAULT NULL, p_metadata jsonb DEFAULT '{}')
  RETURNS TABLE(new_total_xp integer, new_level integer, new_level_name text, level_changed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
  BEGIN
    INSERT INTO xp_transactions (user_id, amount, reason, source_type, source_id, metadata)
      VALUES (p_user_id, p_amount, p_reason, p_source_type, p_source_id, p_metadata);
    UPDATE profiles SET total_xp = COALESCE(total_xp, 0) + p_amount WHERE id = p_user_id;
    RETURN QUERY SELECT p.total_xp, p.current_level, p.level_name, false FROM profiles p WHERE p.id = p_user_id;
  END $$;
  CREATE FUNCTION get_chat_file_chunks(p_file_ids uuid[], p_chunk_limit integer DEFAULT 10)
  RETURNS TABLE(file_id uuid, file_name text, chunks jsonb) LANGUAGE sql STABLE AS $$
    SELECT f.id, f.name, '[]'::jsonb FROM files f WHERE f.id = ANY(p_file_ids)
  $$;
  CREATE FUNCTION get_user_stats(p_user_id uuid)
  RETURNS TABLE(total_quizzes bigint, total_questions bigint) LANGUAGE sql STABLE AS $$
    SELECT count(*), COALESCE(sum(total_questions), 0)::bigint FROM quiz_attempts WHERE user_id = p_user_id
  $$;
  CREATE FUNCTION calculate_user_streak(p_user_id uuid) RETURNS integer LANGUAGE sql STABLE AS $$ SELECT 0 $$;
  CREATE FUNCTION handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  BEGIN
    INSERT INTO public.users (id, email) VALUES (NEW.id, NEW.email) ON CONFLICT DO NOTHING;
    RETURN NEW;
  END $$;
`;

const GRANTS = `
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
`;

let counter = 0;
/** Deterministic UUIDs for fixture rows: stable across runs, unique within one. */
function rowId(prefix) {
  counter += 1;
  return `${prefix}0000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
}

/**
 * @param {import('pg').Pool} pool  a pool on an EMPTY database
 * @param {object} [options]
 * @param {boolean} [options.blockIdRewrite]  add a foreign key from another schema onto "user"(id),
 *        which the id migration does not know how to carry over: the upgrade must fail cleanly.
 * @returns {Promise<{ sessions: Array<{ token: string, person: string | null }>, hostRoles: boolean }>}
 */
export async function buildLegacyDatabase(pool, { blockIdRewrite = false } = {}) {
  counter = 0;
  const client = await pool.connect();
  const sessions = [];
  let hostRoles = true;
  try {
    await client.query(SCHEMA);
    try {
      await ensureTestDatabaseRoles(client);
      await client.query(GRANTS);
    } catch {
      // A test server where roles cannot be created still exercises everything else.
      hostRoles = false;
    }

    const q = (text, params) => client.query(text, params);

    // --- people -------------------------------------------------------------
    for (const [key, person] of Object.entries(PEOPLE)) {
      await q(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", role)
         VALUES ($1, $2, $3, $6, $4, $4, $5)`,
        [person.authId, key, person.email, person.created, person.role === undefined ? 'user' : person.role, person.verified === true],
      );
      await q(
        `INSERT INTO account (id, "accountId", "providerId", "userId", password) VALUES ($1, $2, 'credential', $2, $3)`,
        [`acc_${key}`, person.authId, `scrypt-hash-of-${key}`],
      );
      for (const n of [1, 2]) {
        const token = `tok_${key}_${n}_${'x'.repeat(16)}`;
        sessions.push({ token, person: key });
        await q(
          `INSERT INTO session (id, "expiresAt", token, "userId", "userAgent") VALUES ($1, now() + interval '20 days', $2, $3, 'fixture')`,
          [`ses_${key}_${n}`, token, person.authId],
        );
      }
      const mappedTo = person.contestedId ?? person.dataId;
      if (person.mapped) {
        await q('INSERT INTO auth_id_mapping (better_auth_id, uuid) VALUES ($1, $2)', [person.authId, mappedTo]);
      }
      if (person.dataId && !person.noProfile) {
        const email = person.legacyEmail ?? person.email;
        await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [person.dataId, email]);
        await q('INSERT INTO users (id, email, created_at) VALUES ($1, $2, $3)', [person.dataId, email, person.created]);
        await q(
          `INSERT INTO profiles (id, email, full_name, total_xp, created_at) VALUES ($1, $2, $3, 120, $4)`,
          [person.dataId, email, `${key} (profile)`, person.created],
        );
      }
    }
    // A second profile carrying Gina's address, a person without a sign-in account, a `users` row without profile.
    for (const [id, email, withProfile] of [
      [GINA_SECOND_PROFILE, PEOPLE.gina.email, true], [KATE.dataId, KATE.email, true], [LEO.dataId, LEO.email, false],
    ]) {
      await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
      await q('INSERT INTO users (id, email, created_at) VALUES ($1, $2, $3)', [id, email, day(20)]);
      if (withProfile) {
        await q('INSERT INTO profiles (id, email, full_name, created_at) VALUES ($1, $2, $3, $4)', [id, email, 'second profile', day(20)]);
      }
    }

    // sessions and a sign-in method whose user row is gone
    for (const n of [1, 2, 3]) {
      const token = `tok_ghost_${n}_${'x'.repeat(16)}`;
      sessions.push({ token, person: null });
      await q(
        `INSERT INTO session (id, "expiresAt", token, "userId") VALUES ($1, now() + interval '20 days', $2, 'gh0stUser000000000000000000000000')`,
        [`ses_ghost_${n}`, token],
      );
    }
    await q(`INSERT INTO account (id, "accountId", "providerId", "userId") VALUES ('acc_ghost', 'x', 'credential', 'gh0stUser000000000000000000000000')`);
    // a pending password reset stores the sign-in id as its value
    await q(
      `INSERT INTO verification (id, identifier, value, "expiresAt") VALUES ('ver_1', 'reset-password:abc', $1, now() + interval '1 hour')`,
      [PEOPLE.alice.authId],
    );

    // --- admins -------------------------------------------------------------
    for (const admin of Object.values(ADMINS)) {
      await q(
        `INSERT INTO admin_users (id, email, password_hash, name, is_active, created_at)
         VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6)`,
        [admin.id ?? null, admin.email, bcrypt.hashSync(admin.password, 4), 'Admin', admin.active, day(0)],
      );
    }

    // --- study data ---------------------------------------------------------
    const owners = [
      ...['alice', 'bob', 'carol', 'frank', 'gina', 'henry', 'ivy', 'zoe', 'nora'].map((key) => [key, PEOPLE[key].dataId]),
      ['gina-second-profile', GINA_SECOND_PROFILE],
      ['kate', KATE.dataId],
    ];
    for (const [label, owner] of owners) {
      const folder = rowId('a');
      await q('INSERT INTO folders (id, user_id, name) VALUES ($1, $2, $3)', [folder, owner, `${label} notes`]);
      const file = rowId('b');
      await q(
        `INSERT INTO files (id, user_id, name, size, type, path, folder_id, uploaded_at) VALUES ($1, $2, $3, 2048, 'application/pdf', $4, $5, $6)`,
        [file, owner, `${label}.pdf`, `${owner}/1700000000000-${label}.pdf`, folder, day(30)],
      );
      for (const index of [0, 1]) {
        await q(
          'INSERT INTO file_chunks (id, file_id, chunk_index, content, metadata) VALUES ($1, $2, $3, $4, $5)',
          [rowId('c'), file, index, `${label} chunk ${index}`, { page: index + 1 }],
        );
      }
      const deck = rowId('d');
      await q(
        'INSERT INTO flashcard_decks (id, user_id, file_id, name, file_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [deck, owner, file, `${label} deck`, `${label}.pdf`, day(31)],
      );
      for (const n of [1, 2, 3]) {
        await q(
          `INSERT INTO flashcards (id, deck_id, question, answer, ease_factor, "interval", repetitions, created_at)
           VALUES ($1, $2, $3, $4, 2.6, $5, $5, $6)`,
          [rowId('e'), deck, `${label} Q${n}`, `${label} A${n}`, n, day(31)],
        );
      }
      const quiz = rowId('f');
      await q(
        `INSERT INTO quizzes (id, user_id, title, source_type, questions, question_count, tags, created_at)
         VALUES ($1, $2, $3, 'topic', $4, 1, '["biology"]', $5)`,
        [quiz, owner, `${label} quiz`, JSON.stringify([{ question: 'Q', options: ['a', 'b'], correctAnswer: 0 }]), day(32)],
      );
      await q(
        `INSERT INTO quiz_attempts (id, quiz_id, user_id, score, total_questions, answers, time_spent, created_at)
         VALUES ($1, $2, $3, 80.00, 5, '[]', 42, $4)`,
        [rowId('1'), quiz, owner, day(33)],
      );
      const conversation = rowId('2');
      await q('INSERT INTO study_sessions (id, user_id, title, subject, created_at) VALUES ($1, $2, $3, $4, $5)',
        [conversation, owner, `${label} chat`, 'General', day(34)]);
      for (const [n, role] of [[1, 'user'], [2, 'assistant']]) {
        await q(
          `INSERT INTO chat_conversations (id, user_id, session_id, message_id, role, content, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [rowId('3'), owner, conversation, rowId('4'), role, `${label} message ${n}`, day(34 + n)],
        );
      }
      await q(
        `INSERT INTO xp_transactions (id, user_id, amount, reason, source_type, source_id, created_at) VALUES ($1, $2, 120, 'Completed quiz', 'quiz', $3, $4)`,
        [rowId('5'), owner, quiz, day(33)],
      );
      await q(
        `INSERT INTO user_study_sessions (id, user_id, session_type, content_id, content_title, start_time, score, questions_answered, correct_answers)
         VALUES ($1, $2, 'quiz', $3, $4, $5, 80, 5, 4)`,
        [rowId('6'), owner, quiz, `${label} quiz`, day(33)],
      );
      await q(
        `INSERT INTO user_daily_goals (id, user_id, goal_date, quiz_completed) VALUES ($1, $2, '2025-02-03', 1)`,
        [rowId('7'), owner],
      );
    }
    // Leo: only a `users` row, but he owns a quiz (quizzes.user_id references users, not profiles).
    await q(`INSERT INTO quizzes (id, user_id, title, source_type, question_count) VALUES ($1, $2, 'leo quiz', 'manual', 0)`, [rowId('f'), LEO.dataId]);
    // An attempt (on Alice's quiz) recorded under a UUID that belongs to nobody.
    await q(
      `INSERT INTO quiz_attempts (id, quiz_id, user_id, score, total_questions)
       SELECT $1, q.id, $2, 50, 2 FROM quizzes q WHERE q.title = 'alice quiz'`,
      [rowId('1'), NOBODY],
    );

    // Notification rows: the old code keyed them by the sign-in id when that was a UUID.
    await q(`INSERT INTO push_tokens (id, user_id, token, device_type) VALUES ($1, $2, 'ExponentPushToken[ivy-phone]', 'ios')`, [rowId('8'), PEOPLE.ivy.authId]);
    await q(`INSERT INTO push_tokens (id, user_id, token, device_type) VALUES ($1, $2, 'ExponentPushToken[alice-phone]', 'ios')`, [rowId('8'), PEOPLE.alice.dataId]);
    await q('INSERT INTO notification_preferences (id, user_id, daily_reminder) VALUES ($1, $2, false)', [rowId('9'), PEOPLE.alice.dataId]);
    await q(`INSERT INTO user_blocklist (id, user_id, blocked_user_id, reason) VALUES ($1, $2, $3, 'spam')`, [rowId('9'), PEOPLE.alice.dataId, PEOPLE.bob.dataId]);

    if (blockIdRewrite) {
      await q(`
        CREATE SCHEMA reporting;
        CREATE TABLE reporting.signins (id serial PRIMARY KEY, user_id text NOT NULL REFERENCES public."user" (id));
      `);
      await q('INSERT INTO reporting.signins (user_id) VALUES ($1)', [PEOPLE.alice.authId]);
    }
  } finally {
    client.release();
  }
  return { sessions, hostRoles };
}

/**
 * Everything observable about a database: each table's rows and the catalog
 * (columns, constraints, indexes, functions, triggers, policies, views,
 * privileges). Two snapshots compare equal exactly when nothing was changed.
 */
export async function snapshotDatabase(pool) {
  const client = await pool.connect();
  try {
    const list = async (text) => (await client.query(text)).rows;
    const userSchemas = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`;

    const tables = await list(`
      SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND ${userSchemas} ORDER BY 1, 2`);
    const data = {};
    for (const { schema, name } of tables) {
      const { rows } = await client.query(`SELECT to_jsonb(t)::text AS row FROM "${schema}"."${name}" t ORDER BY 1`);
      data[`${schema}.${name}`] = rows.map((r) => r.row);
    }

    const catalog = {
      relations: await list(`
        SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
               c.relrowsecurity, c.relforcerowsecurity, c.relacl::text AS acl, c.reloptions::text AS options
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'i') AND ${userSchemas} ORDER BY 2, 3`),
      columns: await list(`
        SELECT table_schema, table_name, ordinal_position, column_name, data_type, udt_name, is_nullable,
               column_default, is_generated, generation_expression, is_identity
        FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, 3`),
      constraints: await list(`
        SELECT n.nspname AS schema, c.conrelid::regclass::text AS tbl, c.conname, c.convalidated,
               pg_get_constraintdef(c.oid) AS def
        FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE ${userSchemas} ORDER BY 1, 2, 3`),
      indexes: await list(`
        SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, 3`),
      functions: await list(`
        SELECT p.oid::int AS oid, n.nspname AS schema, p.proname, p.prosecdef, p.proacl::text AS acl,
               pg_get_functiondef(p.oid) AS def
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p') AND ${userSchemas} ORDER BY 2, 3, 6`),
      triggers: await list(`
        SELECT t.tgrelid::regclass::text AS tbl, t.tgname, pg_get_triggerdef(t.oid) AS def
        FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1, 2`),
      policies: await list(`
        SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check
        FROM pg_policies ORDER BY 1, 2, 3`),
      views: await list(`
        SELECT schemaname, viewname, definition FROM pg_views
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`),
      schemas: await list(`SELECT n.nspname, n.nspacl::text AS acl FROM pg_namespace n WHERE ${userSchemas} ORDER BY 1`),
      defaultPrivileges: await list(`
        SELECT d.defaclrole::regrole::text AS role, d.defaclnamespace::regnamespace::text AS schema,
               d.defaclobjtype::text AS type, d.defaclacl::text AS acl
        FROM pg_default_acl d ORDER BY 1, 2, 3`),
    };
    return { data, catalog };
  } finally {
    client.release();
  }
}
