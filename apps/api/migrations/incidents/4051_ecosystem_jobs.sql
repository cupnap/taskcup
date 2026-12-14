CREATE TABLE ecosystem_job_owners (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  dispatched_at timestamptz NOT NULL DEFAULT '-infinity'
);

CREATE TABLE ecosystem_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES ecosystem_job_owners(project_id) ON DELETE CASCADE,
  kind text NOT NULL,
  subject_id uuid NOT NULL,
  request_id uuid NOT NULL,
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  lease_id uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('done','discarded','failed')),
  UNIQUE (kind, subject_id, request_id),
  CHECK ((lease_id IS NULL) = (lease_until IS NULL)),
  CHECK ((finished_at IS NULL) = (outcome IS NULL))
);

CREATE INDEX ecosystem_jobs_pending ON ecosystem_jobs(project_id, ready_at, id) WHERE finished_at IS NULL;
CREATE INDEX ecosystem_jobs_leased ON ecosystem_jobs(project_id, lease_until) WHERE lease_until IS NOT NULL;
CREATE INDEX ecosystem_jobs_retention ON ecosystem_jobs(finished_at, id) WHERE finished_at IS NOT NULL;
