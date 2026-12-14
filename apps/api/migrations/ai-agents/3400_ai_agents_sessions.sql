CREATE TABLE ai_agent_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text NOT NULL CHECK (length(description) <= 1000),
  enabled boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);

CREATE INDEX ai_agent_profiles_project_name ON ai_agent_profiles (project_id, name, id);

CREATE TABLE ai_agent_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES ai_agent_profiles(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_credential jsonb NOT NULL,
  agent_version integer NOT NULL CHECK (agent_version > 0),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','waiting','succeeded','failed','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX ai_agent_sessions_owner_updated ON ai_agent_sessions (owner_id, updated_at DESC, id DESC);
CREATE INDEX ai_agent_sessions_agent_updated ON ai_agent_sessions (agent_id, updated_at DESC, id DESC);
CREATE INDEX ai_agent_sessions_issue ON ai_agent_sessions (issue_id);

CREATE FUNCTION ai_agent_remove_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets
    WHERE namespace=TG_ARGV[0] AND reference=OLD.id::text;
  RETURN OLD;
END
$$;

CREATE TRIGGER ai_agent_profile_content AFTER DELETE ON ai_agent_profiles FOR EACH ROW
  EXECUTE FUNCTION ai_agent_remove_content('ai-agents.profile');
CREATE TRIGGER ai_agent_session_content AFTER DELETE ON ai_agent_sessions FOR EACH ROW
  EXECUTE FUNCTION ai_agent_remove_content('ai-agents.session');
