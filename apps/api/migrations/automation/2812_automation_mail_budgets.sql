ALTER TABLE automation_runs
  ADD COLUMN reserved_mail_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT automation_runs_reserved_mail_count_check CHECK (reserved_mail_count>=0) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('automation.run_reserved_mail_count_check','automation_runs','automation_runs_reserved_mail_count_check');

CREATE TABLE automation_mail_budget_locks (
  scope smallint NOT NULL CHECK (scope IN (1,2)),
  subject uuid NOT NULL,
  PRIMARY KEY(scope,subject)
);
CREATE TABLE automation_mail_reservations (
  id uuid PRIMARY KEY,
  queue_owner uuid NOT NULL,
  rule_id uuid NOT NULL,
  recipients integer NOT NULL CHECK (recipients BETWEEN 1 AND 50),
  reserved_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX automation_mail_project_daily ON automation_mail_reservations(queue_owner,reserved_at);
CREATE INDEX automation_mail_rule_daily ON automation_mail_reservations(rule_id,reserved_at);
CREATE INDEX automation_mail_reservations_expiry ON automation_mail_reservations(reserved_at,id);
