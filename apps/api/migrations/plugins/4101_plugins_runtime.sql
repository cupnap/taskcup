ALTER TABLE plugin_installations
  ADD COLUMN runtime_generation bigint NOT NULL DEFAULT 1,
  ADD COLUMN runtime_served_at timestamptz;

CREATE FUNCTION plugin_advance_runtime() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.manifest IS DISTINCT FROM NEW.manifest OR OLD.enabled IS DISTINCT FROM NEW.enabled THEN
    NEW.runtime_generation := OLD.runtime_generation + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER plugin_runtime_generation BEFORE UPDATE OF manifest, enabled ON plugin_installations
  FOR EACH ROW EXECUTE FUNCTION plugin_advance_runtime();

CREATE TABLE plugin_schedules (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  key text NOT NULL,
  interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
  due_at timestamptz NOT NULL,
  PRIMARY KEY (installation_id, key)
);
CREATE INDEX plugin_schedules_due ON plugin_schedules (due_at, installation_id);

CREATE TABLE plugin_runtime_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  generation bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('scheduled', 'web', 'queues', 'postFunctions', 'automationActions')),
  module_key text NOT NULL,
  request_key text,
  payload text NOT NULL,
  actor_id uuid,
  project_id uuid,
  issue_id uuid,
  attempts smallint NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  lease uuid,
  admitted boolean NOT NULL DEFAULT false,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  error_code text,
  UNIQUE (installation_id, kind, module_key, request_key)
);
CREATE INDEX plugin_runtime_live ON plugin_runtime_jobs (installation_id, ready_at, id) WHERE state IN ('pending', 'running');
CREATE INDEX plugin_runtime_due ON plugin_runtime_jobs (ready_at, installation_id) WHERE admitted AND state IN ('pending', 'running');
CREATE INDEX plugin_runtime_history ON plugin_runtime_jobs (installation_id, created_at DESC, id DESC);
CREATE INDEX plugin_runtime_finished ON plugin_runtime_jobs (finished_at) WHERE finished_at IS NOT NULL;
