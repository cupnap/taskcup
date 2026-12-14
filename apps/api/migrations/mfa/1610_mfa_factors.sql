CREATE TABLE mfa_totp (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  last_step bigint NOT NULL
);

CREATE TABLE mfa_recovery_codes (
  user_id uuid NOT NULL REFERENCES mfa_totp ON DELETE CASCADE,
  code_hash text NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);

CREATE TABLE mfa_passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  signature_counter bigint NOT NULL CHECK (signature_counter >= 0),
  transports text[],
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz
);
CREATE INDEX mfa_passkeys_by_user ON mfa_passkeys(user_id, name, id);

CREATE TABLE mfa_factor_challenges (
  token_hash text PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('totp-login','totp-enroll','totp-setup','passkey-register','passkey-login')),
  user_id uuid REFERENCES users ON DELETE CASCADE,
  session_id uuid REFERENCES sessions ON DELETE CASCADE,
  password_changed_at timestamptz,
  session_generation bigint,
  challenge text,
  passkey_name text,
  remember boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes',
  CHECK ((purpose='passkey-login') = (user_id IS NULL)),
  CHECK ((purpose IN ('totp-setup','passkey-register')) = (session_id IS NOT NULL))
);
CREATE INDEX mfa_factor_challenges_by_expiry ON mfa_factor_challenges(expires_at, token_hash);
CREATE INDEX mfa_factor_challenges_by_user ON mfa_factor_challenges(user_id);
CREATE INDEX mfa_factor_challenges_by_session ON mfa_factor_challenges(session_id);

CREATE TABLE mfa_attempt_budgets (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX mfa_attempt_budgets_by_expiry ON mfa_attempt_budgets(expires_at, bucket);

CREATE FUNCTION remove_mfa_factor_secret() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'mfa_totp' THEN
    DELETE FROM integration_secrets WHERE namespace='mfa-totp' AND reference=OLD.user_id::text;
  ELSIF OLD.purpose IN ('totp-enroll','totp-setup') THEN
    DELETE FROM integration_secrets WHERE namespace='mfa-totp-pending' AND reference=OLD.token_hash;
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER mfa_totp_remove_secret AFTER DELETE ON mfa_totp
  FOR EACH ROW EXECUTE FUNCTION remove_mfa_factor_secret();
CREATE TRIGGER mfa_challenge_remove_secret AFTER DELETE ON mfa_factor_challenges
  FOR EACH ROW EXECUTE FUNCTION remove_mfa_factor_secret();
