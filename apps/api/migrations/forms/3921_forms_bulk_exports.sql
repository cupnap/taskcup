CREATE SEQUENCE form_export_dispatch;
CREATE TABLE form_export_turns (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0,
  lease_until timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX form_export_turn_order ON form_export_turns(last_dispatch,project_id);

CREATE TABLE form_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential jsonb NOT NULL,
  request jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  error_code text,
  attempts integer NOT NULL DEFAULT 0,
  lease_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX form_export_jobs_active ON form_export_jobs(project_id,ready_at,id)
  WHERE state IN ('queued','running');
CREATE INDEX form_export_jobs_expiry ON form_export_jobs(expires_at,id);

CREATE TABLE form_export_targets (
  job_id uuid NOT NULL REFERENCES form_export_jobs(id) ON DELETE CASCADE,
  form_id uuid NOT NULL,
  PRIMARY KEY(job_id,form_id)
);
