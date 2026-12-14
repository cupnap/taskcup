CREATE TABLE oauth_peers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, origin text NOT NULL,
  client_id uuid NOT NULL, scopes text[] NOT NULL, enabled boolean NOT NULL DEFAULT true,
  deleted_at timestamptz
);
CREATE INDEX oauth_peer_directory ON oauth_peers(name,id) WHERE deleted_at IS NULL;
CREATE TABLE oauth_peer_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),peer_id uuid NOT NULL REFERENCES oauth_peers,
  user_id uuid REFERENCES users ON DELETE SET NULL,session_id uuid,
  state_hash text UNIQUE,state_deadline timestamptz,invalidated boolean NOT NULL DEFAULT false,
  phase text NOT NULL CHECK (phase IN ('authorize','exchange','resources','connected','refresh','error','revoke')),
  run_id uuid NOT NULL DEFAULT gen_random_uuid(),attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz,can_refresh boolean NOT NULL DEFAULT false,
  resources jsonb NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX oauth_one_peer_link ON oauth_peer_links(peer_id,user_id) WHERE NOT invalidated;
CREATE INDEX oauth_due_peer_auth ON oauth_peer_links(state_deadline) WHERE phase='authorize';
CREATE INDEX oauth_due_peer_refresh ON oauth_peer_links(expires_at) WHERE phase='connected';
CREATE INDEX oauth_peer_cleanup ON oauth_peer_links(id) WHERE invalidated AND phase<>'revoke';
CREATE FUNCTION oauth_forget_peer_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE namespace='oauth-peer-link' AND reference=OLD.id::text;
  RETURN OLD;
END $$;
CREATE TRIGGER oauth_peer_forget AFTER DELETE ON oauth_peer_links FOR EACH ROW EXECUTE FUNCTION oauth_forget_peer_link();
CREATE FUNCTION oauth_peer_disable_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE oauth_peer_links SET invalidated=true WHERE user_id=NEW.id AND NOT invalidated;
  RETURN NEW;
END $$;
CREATE TRIGGER oauth_peer_disable AFTER UPDATE OF active ON users FOR EACH ROW
  WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION oauth_peer_disable_user();
