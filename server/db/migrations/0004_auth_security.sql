-- Sign-in and account security.
--
-- Everything here is additive and safe to run on a database that already has
-- some of it.

-- One-time codes that hand a finished Google/Apple web sign-in to the web app.
-- Only the SHA-256 of a code is stored; a code is valid for 60 seconds and is
-- spent by setting used_at.
CREATE TABLE IF NOT EXISTS oauth_exchange_codes (
  code_hash   text PRIMARY KEY,
  session_id  text NOT NULL,
  user_id     text NOT NULL,
  is_new_user boolean NOT NULL DEFAULT false,
  notice      text,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS oauth_exchange_codes_expires_at_idx ON oauth_exchange_codes (expires_at);

-- Security-relevant things that happened to an account (a password removed
-- when a verified provider identity was linked, a password change, an
-- administrator signing in). Append-only; user_id is the canonical user id.
CREATE TABLE IF NOT EXISTS security_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     text,
  event_type  text NOT NULL,
  ip_address  text,
  user_agent  text,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS security_events_user_created_idx ON security_events (user_id, created_at DESC);

-- Sign-in looks accounts up by address regardless of letter case.
CREATE INDEX IF NOT EXISTS user_email_lower_idx ON "user" (lower(email));

-- Both tables go with what they describe: a code with its session (sign-out,
-- password reset), events and codes with their user (account deletion).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oauth_exchange_codes_session_fk') THEN
    DELETE FROM oauth_exchange_codes c WHERE NOT EXISTS (SELECT 1 FROM session s WHERE s.id = c.session_id);
    ALTER TABLE oauth_exchange_codes
      ADD CONSTRAINT oauth_exchange_codes_session_fk FOREIGN KEY (session_id) REFERENCES session (id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'security_events_user_fk') THEN
    DELETE FROM security_events e WHERE e.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = e.user_id);
    ALTER TABLE security_events
      ADD CONSTRAINT security_events_user_fk FOREIGN KEY (user_id) REFERENCES "user" (id) ON DELETE CASCADE;
  END IF;
END
$$;

-- A provider identity (Google/Apple account id) belongs to at most one user.
-- Older code could, in theory, have written the same identity twice; in that
-- case the index is left out rather than failing the upgrade, and the
-- application still serialises linking with advisory locks.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM account GROUP BY "providerId", "accountId" HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'account has duplicate (providerId, accountId) rows; unique index not created';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS account_provider_account_uidx ON account ("providerId", "accountId");
  END IF;
END
$$;

-- Sessions are looked up by token on every request and removed per user on
-- password change, password reset and account linking.
CREATE INDEX IF NOT EXISTS session_token_idx ON session (token);
CREATE INDEX IF NOT EXISTS session_user_id_idx ON session ("userId");
