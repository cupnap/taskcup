CREATE TABLE sso_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  protocol text NOT NULL CHECK (protocol IN ('oidc','saml')),
  config jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  jit boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1
);
CREATE TABLE sso_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  challenge text NOT NULL,
  verified_at timestamptz,
  provider_id uuid REFERENCES sso_providers ON DELETE SET NULL,
  approved boolean NOT NULL DEFAULT false,
  CHECK (verified_at IS NOT NULL OR (provider_id IS NULL AND NOT approved))
);
CREATE TABLE sso_identities (
  provider_id uuid REFERENCES sso_providers ON DELETE CASCADE,
  subject text NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY(provider_id,subject),
  UNIQUE(provider_id,user_id)
);
CREATE TABLE sso_group_maps (
  provider_id uuid REFERENCES sso_providers ON DELETE CASCADE,
  attribute text NOT NULL,
  group_id uuid PRIMARY KEY REFERENCES permission_groups ON DELETE CASCADE
);
CREATE TABLE sso_synced_members (
  provider_id uuid REFERENCES sso_providers ON DELETE CASCADE,
  group_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY(group_id,user_id),
  FOREIGN KEY(group_id,user_id) REFERENCES permission_group_members ON DELETE CASCADE
);
CREATE TABLE sso_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  signup text NOT NULL DEFAULT 'closed' CHECK (signup IN ('closed','approved','public')),
  restrict_invites boolean NOT NULL DEFAULT false
);
INSERT INTO sso_policy DEFAULT VALUES;
CREATE TABLE sso_required_groups (group_id uuid PRIMARY KEY REFERENCES permission_groups ON DELETE CASCADE);
CREATE FUNCTION sso_required(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT FROM permission_group_members m JOIN sso_required_groups USING(group_id) WHERE m.user_id=account)
$$;
ALTER TABLE sessions ADD COLUMN sso_provider_id uuid,
  ADD CONSTRAINT sessions_sso_provider_id_fkey
    FOREIGN KEY (sso_provider_id) REFERENCES sso_providers ON DELETE CASCADE NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.sessions.sso_provider_fk','sessions','sessions_sso_provider_id_fkey');
CREATE TABLE sso_requests (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  provider_id uuid NOT NULL REFERENCES sso_providers ON DELETE CASCADE,
  revision integer NOT NULL,
  payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '5 minutes'
);
CREATE INDEX sso_requests_expiry ON sso_requests(expires_at);
