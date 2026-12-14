ALTER TABLE automation_runs ADD COLUMN checkpoint jsonb;

CREATE TABLE automation_run_commits (
  writer_xid xid8 PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  chain_depth smallint NOT NULL
);
CREATE INDEX automation_run_commits_run ON automation_run_commits(run_id);
