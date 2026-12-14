ALTER TABLE users
  ADD COLUMN job_title text NOT NULL DEFAULT '' CHECK (char_length(job_title) <= 120),
  ADD COLUMN avatar_data text CHECK (length(avatar_data) <= 175000),
  ADD COLUMN email_visibility text NOT NULL DEFAULT 'visible'
    CHECK (email_visibility IN ('visible','masked','hidden')),
  ADD COLUMN profile_visibility text NOT NULL DEFAULT 'public'
    CHECK (profile_visibility IN ('public','private')),
  ADD COLUMN activity_started_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN deletion_at timestamptz,
  ADD COLUMN deletion_restore_active boolean,
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT users_pending_deletion CHECK (
    (deletion_at IS NULL AND deletion_restore_active IS NULL) OR
    (deletion_at IS NOT NULL AND deletion_restore_active IS NOT NULL AND NOT active AND deleted_at IS NULL)),
  ADD CONSTRAINT users_deleted_account CHECK (
    deleted_at IS NULL OR (NOT active AND NOT sysadmin AND NOT service_account AND password_hash IS NULL));

CREATE INDEX users_pending_deletion ON users(deletion_at, id) WHERE deletion_at IS NOT NULL;

CREATE TABLE directory_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  inactive_days integer NOT NULL DEFAULT 0 CHECK (inactive_days BETWEEN 0 AND 3650),
  invitation_mode text NOT NULL DEFAULT 'administrators'
    CHECK (invitation_mode IN ('administrators','approval','everyone'))
);
INSERT INTO directory_policy DEFAULT VALUES;

-- Retain last use after sessions or credentials are purged without changing
-- the lock order or introducing writes on the authenticated request path.
CREATE TABLE directory_account_activity (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  last_active_at timestamptz NOT NULL
);
CREATE FUNCTION retain_directory_session_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO directory_account_activity(user_id,last_active_at)
  SELECT u.id,OLD.last_seen_at FROM users u WHERE u.id=OLD.user_id AND u.deleted_at IS NULL
  ON CONFLICT(user_id) DO UPDATE SET last_active_at=greatest(directory_account_activity.last_active_at,excluded.last_active_at);
  RETURN OLD;
END $$;
CREATE TRIGGER retain_directory_session_activity AFTER DELETE ON sessions
FOR EACH ROW EXECUTE FUNCTION retain_directory_session_activity();

CREATE FUNCTION directory_last_activity(account uuid, login timestamptz) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT greatest(login,
    (SELECT last_seen_at FROM sessions WHERE user_id=account ORDER BY last_seen_at DESC,id DESC LIMIT 1),
    (SELECT last_active_at FROM directory_account_activity WHERE user_id=account),
    (SELECT max(last_used_at) FROM api_tokens WHERE owner_id=account))
$$;
