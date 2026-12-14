CREATE TABLE import_provider_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  taskcup_token_id uuid,
  provider text NOT NULL CHECK (provider IN ('trello','asana','monday','clickup','bugzilla','github',
    'mantis','redmine','trac','pivotal','fogbugz')),
  base_url text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours')
);
CREATE INDEX import_provider_connections_expiry ON import_provider_connections (expires_at,id);

CREATE FUNCTION remove_import_provider_secret() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE namespace='import-provider' AND reference=OLD.id::text;
  RETURN OLD;
END;
$$;
CREATE TRIGGER import_provider_connection_secret_deleted AFTER DELETE ON import_provider_connections
  FOR EACH ROW EXECUTE FUNCTION remove_import_provider_secret();
