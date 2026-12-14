CREATE TABLE automation_outgoing_credentials (
  rule_id uuid NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  step int NOT NULL CHECK (step BETWEEN 0 AND 63),
  rule_version int NOT NULL,
  revision uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  PRIMARY KEY (rule_id,step)
);

CREATE TABLE automation_outgoing_jobs (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL UNIQUE REFERENCES automation_runs(id) ON DELETE CASCADE,
  name text NOT NULL,
  step integer NOT NULL,
  project_id uuid,
  issue_id uuid,
  source_issue_ids uuid[] NOT NULL DEFAULT '{}',
  credential_revision uuid,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','preparing','sending','waiting_mail','success','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  code text,
  queue_owner uuid GENERATED ALWAYS AS (coalesce(project_id,'00000000-0000-0000-0000-000000000000'::uuid)) STORED
);
CREATE INDEX automation_outgoing_ready ON automation_outgoing_jobs(next_at,id)
  WHERE state IN ('queued','preparing','sending','waiting_mail');
CREATE INDEX automation_outgoing_project_ready ON automation_outgoing_jobs(queue_owner,next_at,id)
  WHERE state IN ('queued','preparing','sending','waiting_mail');
CREATE INDEX automation_outgoing_project_leases ON automation_outgoing_jobs(queue_owner,next_at)
  WHERE state IN ('preparing','sending');

CREATE SEQUENCE automation_outgoing_dispatch_seq;
CREATE TABLE automation_outgoing_queue_owners (
  queue_owner uuid PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT 0
);
CREATE INDEX automation_outgoing_dispatch_order ON automation_outgoing_queue_owners(last_dispatch,queue_owner);

CREATE FUNCTION automation_register_outgoing_queue_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO automation_outgoing_queue_owners(queue_owner) VALUES(NEW.queue_owner) ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_outgoing_queue_owner_added AFTER INSERT ON automation_outgoing_jobs
  FOR EACH ROW EXECUTE FUNCTION automation_register_outgoing_queue_owner();

CREATE FUNCTION automation_outgoing_clear_secret() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='automation_outgoing_credentials' THEN
    DELETE FROM integration_secrets WHERE namespace='automation.outgoing.credential' AND reference=OLD.revision::text;
  ELSE
    DELETE FROM integration_secrets WHERE namespace IN ('automation.outgoing.payload','automation.outgoing.result') AND reference=OLD.id::text;
    IF OLD.name='automation.email' THEN
      UPDATE mail_delivery SET state='skipped',completed_at=clock_timestamp()
        WHERE notice_template='automation.custom-email' AND notice_reference=OLD.id::text AND state IN ('queued','retry');
    END IF;
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER automation_outgoing_credential_removed AFTER DELETE ON automation_outgoing_credentials
  FOR EACH ROW EXECUTE FUNCTION automation_outgoing_clear_secret();
CREATE TRIGGER automation_outgoing_job_removed AFTER DELETE ON automation_outgoing_jobs
  FOR EACH ROW EXECUTE FUNCTION automation_outgoing_clear_secret();

CREATE FUNCTION automation_outgoing_drop_stale_credentials() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.deleted AND OLD.actor_id=NEW.actor_id AND OLD.owner_id=NEW.owner_id
    AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id AND OLD.project_ids IS NOT DISTINCT FROM NEW.project_ids THEN
    UPDATE automation_outgoing_credentials c SET rule_version=NEW.version
      WHERE c.rule_id=NEW.id AND c.rule_version=OLD.version AND OLD.steps->c.step=NEW.steps->c.step;
  END IF;
  DELETE FROM automation_outgoing_credentials WHERE rule_id=NEW.id AND rule_version<>NEW.version;
  UPDATE automation_outgoing_jobs j SET next_at=clock_timestamp() FROM automation_runs r
    WHERE r.rule_id=NEW.id AND r.status='queued' AND r.checkpoint IS NOT NULL
      AND r.id=j.run_id AND j.state IN ('queued','waiting_mail');
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_outgoing_rule_changed AFTER UPDATE OF version ON automation_rules
  FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version) EXECUTE FUNCTION automation_outgoing_drop_stale_credentials();

CREATE FUNCTION automation_outgoing_run_finished() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM automation_outgoing_jobs WHERE run_id=NEW.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_outgoing_run_finished AFTER UPDATE OF status ON automation_runs
  FOR EACH ROW WHEN (OLD.status='queued' AND NEW.status<>'queued') EXECUTE FUNCTION automation_outgoing_run_finished();
