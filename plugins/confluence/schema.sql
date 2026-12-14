CREATE TABLE IF NOT EXISTS integration_secrets (
  namespace text NOT NULL,
  reference text NOT NULL,
  key_id text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL,
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  PRIMARY KEY(namespace, reference)
);

CREATE TABLE IF NOT EXISTS confluence_installations (
  id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS confluence_callbacks (
  id uuid PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES confluence_installations ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS confluence_uninstalled (
  installation_id uuid PRIMARY KEY,
  callback_digest text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS confluence_connections (
  installation_id uuid NOT NULL REFERENCES confluence_installations ON DELETE CASCADE,
  user_id uuid NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  refresh_id uuid,
  refresh_until timestamptz,
  edition text NOT NULL CHECK (edition IN ('cloud','data-center')),
  PRIMARY KEY(installation_id,user_id)
);

CREATE TABLE IF NOT EXISTS confluence_oauth (
  digest text PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES confluence_installations ON DELETE CASCADE,
  user_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('start','authorize','exchange')),
  browser text,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS confluence_jobs (
  id uuid NOT NULL,
  installation_id uuid NOT NULL REFERENCES confluence_installations ON DELETE CASCADE,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL,
  issue_id uuid,
  version_id uuid,
  revision uuid NOT NULL,
  input jsonb NOT NULL,
  result jsonb,
  error_code text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  ready_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id,user_id,id)
);

CREATE TABLE IF NOT EXISTS confluence_job_owners (
  id text PRIMARY KEY,
  last_served_at timestamptz,
  installation_id uuid NOT NULL REFERENCES confluence_installations ON DELETE CASCADE
);

ALTER TABLE confluence_jobs ADD COLUMN IF NOT EXISTS owner_id text
  GENERATED ALWAYS AS (installation_id::text || '/' || project_id::text) STORED;
INSERT INTO confluence_job_owners(id,installation_id)
  SELECT DISTINCT owner_id,installation_id FROM confluence_jobs WHERE status='pending'
  ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS confluence_jobs_owner_ready ON confluence_jobs(owner_id,ready_at,created_at,id)
  WHERE status='pending';
CREATE INDEX IF NOT EXISTS confluence_jobs_ready ON confluence_jobs(ready_at,created_at)
  WHERE status='pending';

CREATE INDEX IF NOT EXISTS confluence_oauth_owner ON confluence_oauth(installation_id,user_id);
