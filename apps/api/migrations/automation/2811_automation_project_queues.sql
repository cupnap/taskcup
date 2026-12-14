CREATE SEQUENCE automation_run_dispatch_seq;

CREATE TABLE automation_run_queue_owners (
  queue_owner uuid PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT 0
);
CREATE INDEX automation_run_dispatch_order ON automation_run_queue_owners(last_dispatch,queue_owner);

-- Existing run journals keep a NULL owner until the cursor projects them.
ALTER TABLE automation_runs ADD COLUMN queue_owner uuid;

CREATE FUNCTION automation_set_run_queue_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.queue_owner := coalesce(NEW.project_id,'00000000-0000-0000-0000-000000000000'::uuid);
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_run_queue_owner_set BEFORE INSERT OR UPDATE OF project_id,queue_owner ON automation_runs
  FOR EACH ROW EXECUTE FUNCTION automation_set_run_queue_owner();

CREATE FUNCTION automation_register_run_queue_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO automation_run_queue_owners(queue_owner) VALUES(NEW.queue_owner) ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_run_queue_owner_added AFTER INSERT OR UPDATE OF project_id,queue_owner,status ON automation_runs
  FOR EACH ROW WHEN (NEW.status='queued' AND NEW.queue_owner IS NOT NULL)
  EXECUTE FUNCTION automation_register_run_queue_owner();

CREATE TABLE automation_webhook_project_requests (
  queue_owner uuid NOT NULL,
  rule_id uuid NOT NULL,
  delivery_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(queue_owner,rule_id,delivery_id),
  FOREIGN KEY(rule_id,delivery_id) REFERENCES automation_webhook_requests(rule_id,delivery_id) ON DELETE CASCADE
);
CREATE INDEX automation_webhook_requests_project_rate ON automation_webhook_project_requests(queue_owner,received_at);
CREATE INDEX automation_webhook_requests_project_cleanup ON automation_webhook_project_requests(rule_id,delivery_id);

CREATE TABLE automation_project_usage (
  queue_owner uuid NOT NULL,
  month date NOT NULL,
  executions bigint NOT NULL CHECK (executions>=0),
  PRIMARY KEY(month,queue_owner)
);

INSERT INTO core_backfills(name,completed_at)
  SELECT b.name,CASE WHEN NOT EXISTS (SELECT FROM automation_runs) THEN now() END
  FROM (VALUES ('automation.run_queue'),('automation.removed_run_usage')) b(name);

CREATE FUNCTION automation_legacy_meter_start() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT date_trunc('month',applied_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  FROM taskcup_migrations WHERE name='2811_automation_project_queues.sql'
$$;

-- A rule scope can change before either cursor reaches its historical runs.
CREATE TABLE automation_legacy_rule_scopes (
  rule_id uuid PRIMARY KEY,
  site_wide boolean NOT NULL
);
CREATE FUNCTION automation_preserve_legacy_rule_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.project_ids IS NULL)=(NEW.project_ids IS NULL) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT FROM core_backfills WHERE name='automation.removed_run_usage' AND completed_at IS NULL) THEN
    INSERT INTO automation_legacy_rule_scopes(rule_id,site_wide)
    VALUES(OLD.id,OLD.project_ids IS NULL) ON CONFLICT DO NOTHING;
  END IF;
  IF TG_OP='DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_preserve_legacy_rule_scope BEFORE UPDATE OF project_ids OR DELETE ON automation_rules
  FOR EACH ROW EXECUTE FUNCTION automation_preserve_legacy_rule_scope();

-- Keep the meter input if a purge removes a run before the live cursor reaches it.
CREATE TABLE automation_removed_legacy_runs (
  id uuid PRIMARY KEY,
  rule_id uuid NOT NULL,
  project_id uuid,
  created_at timestamptz NOT NULL
);
CREATE FUNCTION automation_preserve_removed_legacy_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.created_at>=automation_legacy_meter_start() THEN
    INSERT INTO automation_removed_legacy_runs(id,rule_id,project_id,created_at)
    VALUES(OLD.id,OLD.rule_id,OLD.project_id,OLD.created_at);
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER automation_preserve_removed_legacy_run BEFORE DELETE ON automation_runs
  FOR EACH ROW WHEN (OLD.queue_owner IS NULL AND OLD.steps>0)
  EXECUTE FUNCTION automation_preserve_removed_legacy_run();
