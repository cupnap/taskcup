CREATE SEQUENCE security_detect_retroscan_dispatch;
CREATE TABLE security_detect_retroscans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  actor_id uuid NOT NULL,
  project_id uuid,
  owner text NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','cancelled','failed')),
  phase text NOT NULL DEFAULT 'issues' CHECK (phase IN ('issues','comments','attachments','done')),
  cursor text,
  processed bigint NOT NULL DEFAULT 0,
  findings bigint NOT NULL DEFAULT 0,
  total bigint NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX security_detect_retroscan_ready ON security_detect_retroscans(ready_at) WHERE state IN ('queued','running');
CREATE INDEX security_detect_retroscan_list ON security_detect_retroscans(created_at DESC,id DESC);
CREATE UNIQUE INDEX security_detect_retroscan_active ON security_detect_retroscans(owner) WHERE state IN ('queued','running');
CREATE TABLE security_detect_retroscan_owners (
  owner text PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT 0
);
