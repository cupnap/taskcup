CREATE TABLE issue_ops_archive_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  credential jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  total integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  archived integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  error_code text
);
CREATE INDEX issue_ops_archive_jobs_ready ON issue_ops_archive_jobs(created_at,id)
  WHERE state IN ('queued','running');

CREATE TABLE issue_ops_archive_targets (
  job_id uuid NOT NULL REFERENCES issue_ops_archive_jobs ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  PRIMARY KEY (job_id,issue_id)
);
