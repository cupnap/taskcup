ALTER TABLE sso_domains ADD COLUMN claimed boolean NOT NULL DEFAULT false;
CREATE TABLE sso_signup_pending (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE
);
ALTER TABLE users ADD COLUMN sso_recovery_until timestamptz;
CREATE FUNCTION sso_local_allowed(account users) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT sso_required(account.id) OR (account.sysadmin AND coalesce(account.sso_recovery_until>statement_timestamp(),false))
$$;
ALTER TABLE mfa_factor_challenges ADD COLUMN sso_provider_id uuid REFERENCES sso_providers ON DELETE CASCADE,
  ADD COLUMN sso_revision integer;
CREATE TABLE sso_factor_handoffs (
  token_hash text PRIMARY KEY, ticket_hash text NOT NULL REFERENCES mfa_factor_challenges(token_hash) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '2 minutes'
);
CREATE FUNCTION sso_remove_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE namespace='sso-factor' AND reference=OLD.token_hash;
  RETURN OLD;
END $$;
CREATE TRIGGER sso_discard_handoff AFTER DELETE ON sso_factor_handoffs FOR EACH ROW EXECUTE FUNCTION sso_remove_handoff();
