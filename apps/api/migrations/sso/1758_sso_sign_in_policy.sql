ALTER TABLE sso_policy ADD COLUMN block_personal_tokens boolean NOT NULL DEFAULT false;

CREATE TABLE sso_policy_providers (
  provider_id uuid PRIMARY KEY REFERENCES sso_providers ON DELETE CASCADE
);

-- Preserve explicit organization trust already established through verified domain routing.
INSERT INTO sso_policy_providers
SELECT DISTINCT provider_id FROM sso_domains
WHERE provider_id IS NOT NULL AND verified_at IS NOT NULL AND EXISTS (SELECT FROM sso_required_groups);

CREATE FUNCTION sso_provider_allowed(provider uuid,address text,account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT sso_provider_allowed(provider,address) AND (NOT sso_required(account) OR
    EXISTS (SELECT FROM sso_policy_providers WHERE provider_id=provider))
$$;

CREATE FUNCTION sso_personal_tokens_allowed(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT (SELECT block_personal_tokens FROM sso_policy) OR NOT sso_required(account)
$$;

ALTER TABLE sso_signup_pending ADD COLUMN expires_at timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '24 hours');
CREATE INDEX sso_signup_pending_expiry ON sso_signup_pending(expires_at,user_id);

CREATE TABLE sso_group_conflicts (
  group_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY(group_id,user_id),
  FOREIGN KEY(group_id,user_id) REFERENCES sso_synced_members ON DELETE CASCADE
);
