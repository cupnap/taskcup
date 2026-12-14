CREATE TABLE issue_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential jsonb NOT NULL,
  request jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','cancelled','failed')),
  total integer CHECK (total BETWEEN 0 AND 200000),
  processed integer NOT NULL DEFAULT 0 CHECK (processed >= 0 AND processed <= total),
  attempts integer NOT NULL DEFAULT 0,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  error_code text,
  layout jsonb,
  filename text,
  staged_bytes bigint NOT NULL DEFAULT 0,
  file_bytes bigint NOT NULL DEFAULT 0,
  rendered_batches integer NOT NULL DEFAULT 0,
  widths jsonb NOT NULL DEFAULT '{}',
  assembly_pending boolean NOT NULL DEFAULT false,
  assembly_id uuid,
  CHECK ((state='completed')=(expires_at IS NOT NULL))
);
CREATE INDEX issue_export_ready ON issue_export_jobs(ready_at) WHERE state IN ('queued','running');
CREATE INDEX issue_export_owner ON issue_export_jobs(actor_id,created_at DESC,id DESC);
CREATE INDEX issue_export_expiry ON issue_export_jobs(updated_at,id) WHERE state IN ('completed','cancelled','failed');

CREATE SEQUENCE issue_export_dispatch_order;
CREATE TABLE issue_export_owners (
  actor_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0
);
CREATE TABLE issue_export_batches (
  job_id uuid NOT NULL REFERENCES issue_export_jobs(id) ON DELETE CASCADE,
  position integer NOT NULL,
  issue_ids uuid[] NOT NULL,
  proof bytea,
  data bytea,
  PRIMARY KEY (job_id,position)
);
CREATE TABLE issue_export_file_parts (
  job_id uuid NOT NULL REFERENCES issue_export_jobs(id) ON DELETE CASCADE,
  draft boolean NOT NULL DEFAULT false,
  position integer NOT NULL,
  bytes bytea NOT NULL,
  PRIMARY KEY (job_id,draft,position)
);
