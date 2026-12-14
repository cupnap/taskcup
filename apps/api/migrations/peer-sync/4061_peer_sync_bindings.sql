CREATE TABLE peer_sync_configurations (
  site_id uuid PRIMARY KEY REFERENCES peer_sites(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  enabled boolean NOT NULL,
  sync_comments boolean NOT NULL,
  sync_attachments boolean NOT NULL,
  statuses jsonb NOT NULL,
  priorities jsonb NOT NULL DEFAULT '[]',
  authentication text NOT NULL CHECK (authentication IN ('token','taskcup-oauth','jira-oauth')),
  authorization_state text NOT NULL CHECK (authorization_state IN ('configured','required','pending')),
  oauth_state_hash text UNIQUE,
  oauth_deadline timestamptz,
  oauth_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  oauth_session_id uuid,
  oauth_request_id uuid
);
CREATE INDEX peer_sync_authorization_deadline ON peer_sync_configurations(oauth_deadline,site_id)
  WHERE authorization_state='pending';

CREATE FUNCTION peer_sync_remove_config_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE reference=OLD.site_id::text
    AND namespace IN ('peer-sync.credentials','peer-sync.oauth-pending');
  RETURN OLD;
END
$$;

CREATE TRIGGER peer_sync_config_secrets AFTER DELETE ON peer_sync_configurations
  FOR EACH ROW EXECUTE FUNCTION peer_sync_remove_config_secrets();

CREATE TABLE peer_sync_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL REFERENCES peer_sync_configurations(site_id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  remote_key text NOT NULL CHECK (length(remote_key) BETWEEN 3 AND 266),
  remote_id text,
  initial text NOT NULL CHECK (initial IN ('taskcup','remote','latest')),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','synced','remote-unavailable','authorization-required','local-unavailable','failed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  last_synced_at timestamptz,
  baseline jsonb,
  UNIQUE (site_id, issue_id),
  UNIQUE (site_id, remote_key),
  UNIQUE (site_id, remote_id)
);

CREATE INDEX peer_sync_bindings_issue ON peer_sync_bindings(issue_id);
CREATE INDEX peer_sync_bindings_page ON peer_sync_bindings(site_id,remote_key,id);

CREATE TABLE peer_sync_items (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comment','attachment')),
  origin text NOT NULL CHECK (origin IN ('taskcup','remote','shared')),
  local_id uuid NOT NULL,
  remote_id text NOT NULL,
  local_hash text NOT NULL,
  remote_hash text NOT NULL,
  PRIMARY KEY (binding_id,kind,local_id),
  UNIQUE (binding_id,kind,remote_id)
);
