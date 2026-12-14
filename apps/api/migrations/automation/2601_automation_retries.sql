ALTER TABLE automation_runs
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN ready_at timestamptz NOT NULL DEFAULT clock_timestamp();
CREATE INDEX automation_runs_retry ON automation_runs(ready_at,id) WHERE status='queued';
