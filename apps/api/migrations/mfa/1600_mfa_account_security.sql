CREATE TABLE account_security_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  password_min_length integer NOT NULL DEFAULT 10 CHECK (password_min_length BETWEEN 10 AND 256),
  password_min_score integer NOT NULL DEFAULT 0 CHECK (password_min_score BETWEEN 0 AND 4),
  password_history integer NOT NULL DEFAULT 0 CHECK (password_history BETWEEN 0 AND 10),
  password_max_age_days integer NOT NULL DEFAULT 0 CHECK (password_max_age_days BETWEEN 0 AND 3650),
  session_hours integer NOT NULL DEFAULT 24 CHECK (session_hours BETWEEN 1 AND 8760),
  idle_minutes integer NOT NULL DEFAULT 0 CHECK (idle_minutes BETWEEN 0 AND 1440),
  remember_days integer NOT NULL DEFAULT 14 CHECK (remember_days BETWEEN 0 AND 365),
  captcha_after integer NOT NULL DEFAULT 3 CHECK (captcha_after BETWEEN 0 AND 10),
  admin_reauth_minutes integer NOT NULL DEFAULT 0 CHECK (admin_reauth_minutes BETWEEN 0 AND 120),
  token_verification boolean NOT NULL DEFAULT false
);

INSERT INTO account_security_policy DEFAULT VALUES;

CREATE TABLE account_security_mfa_groups (
  group_id uuid PRIMARY KEY REFERENCES permission_groups ON DELETE CASCADE
);

CREATE FUNCTION account_requires_mfa(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM permission_group_members m
    JOIN account_security_mfa_groups p USING (group_id) WHERE m.user_id=account
  )
$$;

ALTER TABLE users
  ADD COLUMN password_changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN password_renewal_required boolean NOT NULL DEFAULT false,
  ADD COLUMN last_login_at timestamptz,
  ADD COLUMN session_generation bigint NOT NULL DEFAULT 0;

CREATE TABLE account_password_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  password_hash text NOT NULL
);
CREATE INDEX account_password_history_by_user ON account_password_history(user_id, id DESC);

ALTER TABLE sessions
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN device text NOT NULL DEFAULT 'other',
  ADD COLUMN remembered boolean NOT NULL DEFAULT true,
  ADD COLUMN mfa_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN admin_verified_until timestamptz,
  ADD COLUMN tokens_verified_until timestamptz;

-- Old sessions had a fixed fourteen-day lifetime. Recover the issuance date
-- without granting old sessions a fresh lifetime on migration.
UPDATE sessions SET created_at=expires_at-interval '14 days';
CREATE INDEX account_sessions_by_activity ON sessions(user_id, last_seen_at DESC, id DESC);

CREATE TABLE account_devices (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  fingerprint text NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (user_id, fingerprint)
);

CREATE TABLE account_password_renewals (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES users ON DELETE CASCADE,
  session_generation bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '10 minutes'
);
