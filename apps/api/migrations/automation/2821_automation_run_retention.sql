ALTER TABLE automation_runs ADD COLUMN finished_at timestamptz;

CREATE TABLE automation_retention_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 0,
  days integer NOT NULL DEFAULT 365 CHECK (days BETWEEN 1 AND 3650)
);
INSERT INTO automation_retention_settings DEFAULT VALUES;

INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for)
VALUES ('automation.run_queue_owner_required','automation_runs','automation_runs_queue_owner_required',
  'queue_owner','automation.run_queue');
