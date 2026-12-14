CREATE TABLE oauth_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  approval_required boolean NOT NULL DEFAULT false,
  allowed_domains text[] NOT NULL DEFAULT '{}'
);
INSERT INTO oauth_policy DEFAULT VALUES;

CREATE TABLE oauth_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  client_uri text,
  redirect_uris text[] NOT NULL,
  domains text[] NOT NULL,
  scopes text[] NOT NULL,
  auth_method text NOT NULL CHECK (auth_method IN ('none','client_secret_post','client_secret_basic')),
  secret_hash text,
  service_account_id uuid REFERENCES users ON DELETE CASCADE,
  distributed boolean NOT NULL DEFAULT false,
  approved boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((secret_hash IS NULL) = (auth_method='none')),
  CHECK (service_account_id IS NULL OR auth_method<>'none')
);
CREATE INDEX oauth_clients_owner ON oauth_clients(owner_id,name,id);
CREATE FUNCTION oauth_client_allowed(c oauth_clients,p oauth_policy) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT c.enabled AND (NOT p.approval_required OR c.approved)
    AND (cardinality(p.allowed_domains)=0 OR (cardinality(c.domains)>0 AND c.domains <@ p.allowed_domains))
$$;
CREATE TABLE oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX oauth_active_grant ON oauth_grants(client_id,user_id) WHERE revoked_at IS NULL;
CREATE INDEX oauth_grants_owner ON oauth_grants(user_id,created_at,id);
CREATE VIEW oauth_live_grants AS
  SELECT g.id,g.client_id,g.user_id,g.scopes,u.service_account,u.sysadmin,u.language,
    EXISTS(SELECT FROM policy_guests guest WHERE guest.user_id=u.id) AS guest
  FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id CROSS JOIN oauth_policy p
  WHERE g.revoked_at IS NULL AND oauth_client_allowed(c,p) AND u.active AND NOT u.anonymous_author
    AND NOT EXISTS(SELECT FROM sso_signup_pending pending WHERE pending.user_id=u.id)
    AND CASE WHEN u.service_account THEN c.service_account_id=u.id AND NOT EXISTS(SELECT FROM plugin_installations i WHERE i.account_id=u.id)
      ELSE c.service_account_id IS NULL AND (c.distributed OR c.owner_id=u.id) AND sso_personal_tokens_allowed(u.id) END
    AND g.scopes <@ c.scopes;

CREATE TABLE oauth_families (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES oauth_grants ON DELETE CASCADE,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX oauth_family_grant ON oauth_families(grant_id);
CREATE TABLE oauth_codes (
  code_hash text PRIMARY KEY,
  family_id uuid NOT NULL REFERENCES oauth_families ON DELETE CASCADE,
  redirect_uri text NOT NULL, challenge text NOT NULL, nonce text, auth_time timestamptz NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
  used_at timestamptz
);
CREATE TABLE oauth_refresh_tokens (
  token_hash text PRIMARY KEY,
  family_id uuid NOT NULL REFERENCES oauth_families ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '90 days',
  used_at timestamptz
);
CREATE INDEX oauth_refresh_family ON oauth_refresh_tokens(family_id);
CREATE TABLE oauth_access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  family_id uuid NOT NULL REFERENCES oauth_families ON DELETE CASCADE,
  scopes text[] NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour',
  revoked_at timestamptz
);
CREATE INDEX oauth_access_family ON oauth_access_tokens(family_id);
CREATE VIEW oauth_live_access AS
  SELECT a.id,a.token_hash,a.expires_at,a.scopes,f.id AS family_id,g.id AS grant_id,g.client_id,g.user_id,
    g.service_account,g.sysadmin,g.language,g.guest
  FROM oauth_access_tokens a JOIN oauth_families f ON f.id=a.family_id JOIN oauth_live_grants g ON g.id=f.grant_id
  WHERE a.revoked_at IS NULL AND a.expires_at>statement_timestamp() AND f.revoked_at IS NULL
    AND a.scopes <@ f.scopes AND f.scopes <@ g.scopes;
CREATE TABLE oauth_request_budgets (
  token_id uuid PRIMARY KEY REFERENCES oauth_access_tokens ON DELETE CASCADE,
  reset_at timestamptz NOT NULL, spent integer NOT NULL, leased integer NOT NULL
);

-- Deactivation permanently withdraws issued consent, including across reactivation.
CREATE FUNCTION oauth_withdraw_disabled_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE oauth_grants SET revoked_at=now() WHERE user_id=NEW.id AND revoked_at IS NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER oauth_disable AFTER UPDATE OF active ON users FOR EACH ROW
  WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION oauth_withdraw_disabled_account();
