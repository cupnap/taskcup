ALTER TABLE automation_runs
  ADD COLUMN worklog_restriction text,
  ADD CONSTRAINT automation_runs_check CHECK (worklog_restriction IS NULL OR project_id IS NOT NULL) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('automation.run_worklog_project_check','automation_runs','automation_runs_check');
