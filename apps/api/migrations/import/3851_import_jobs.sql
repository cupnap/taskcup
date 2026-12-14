CREATE TABLE import_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  max_file_bytes integer NOT NULL DEFAULT 104857600 CHECK (max_file_bytes BETWEEN 1024 AND 1073741824),
  active_per_user integer NOT NULL DEFAULT 8 CHECK (active_per_user BETWEEN 1 AND 32),
  active_per_project integer NOT NULL DEFAULT 8 CHECK (active_per_project BETWEEN 1 AND 32),
  allow_user_creation boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
INSERT INTO import_settings DEFAULT VALUES;

CREATE SEQUENCE import_dispatch_order;
CREATE TABLE import_job_owners (
  owner_key text PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT 0
);

CREATE TABLE import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  owner_key text NOT NULL REFERENCES import_job_owners(owner_key),
  credential jsonb NOT NULL,
  options jsonb NOT NULL,
  state text NOT NULL DEFAULT 'uploading' CHECK (state IN (
    'uploading','queued','running','ready','completed','cancelled','failed'
  )),
  mode text NOT NULL CHECK (mode IN ('preview','import')),
  digest text,
  report jsonb,
  source_values jsonb NOT NULL DEFAULT '[]',
  total integer NOT NULL DEFAULT 0,
  item_count integer NOT NULL DEFAULT 0,
  next_item integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  created integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  error_code text,
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX import_jobs_dispatch ON import_jobs (owner_key,ready_at,updated_at,id)
  WHERE state IN ('queued','running');
CREATE INDEX import_jobs_quota_actor ON import_jobs (actor_id)
  WHERE state IN ('uploading','queued','running');
CREATE INDEX import_jobs_quota_project ON import_jobs (project_id)
  WHERE state IN ('uploading','queued','running');
CREATE INDEX import_jobs_retention ON import_jobs (updated_at);

CREATE TABLE import_file_chunks (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  bytes bytea NOT NULL,
  PRIMARY KEY (job_id,ordinal)
);

CREATE TABLE import_job_rows (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  line integer NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (job_id,ordinal)
);

CREATE TABLE import_job_problems (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  problem jsonb NOT NULL,
  PRIMARY KEY (job_id,ordinal)
);

CREATE TABLE import_issue_sources (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source text NOT NULL,
  issue_id uuid REFERENCES issues(id) ON DELETE SET NULL,
  PRIMARY KEY (project_id,source)
);

CREATE TABLE import_job_matches (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  reference text NOT NULL,
  issue_id uuid NOT NULL,
  PRIMARY KEY (job_id,reference)
);

CREATE TABLE import_attachment_sources (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  digest text NOT NULL,
  PRIMARY KEY (issue_id,digest)
);
