CREATE TABLE vcs_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gitlab','bitbucket','github')),
  base_url text NOT NULL,
  smart_commits boolean NOT NULL DEFAULT false,
  credential_version integer NOT NULL DEFAULT 1
);
CREATE INDEX vcs_connections_page ON vcs_connections(name,id);

CREATE TABLE vcs_repositories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES vcs_connections ON DELETE CASCADE,
  external_id text NOT NULL,
  name text NOT NULL,
  path text NOT NULL,
  url text NOT NULL,
  UNIQUE(connection_id,external_id)
);
CREATE INDEX vcs_repositories_page ON vcs_repositories(connection_id,path,id);
CREATE TABLE vcs_repository_projects (
  repository_id uuid NOT NULL REFERENCES vcs_repositories ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  PRIMARY KEY(repository_id,project_id)
);

CREATE TABLE vcs_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES vcs_connections ON DELETE CASCADE,
  delivery_key text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  status text NOT NULL CHECK (status IN ('queued','processed','ignored','failed')),
  error text,
  payload jsonb,
  UNIQUE(connection_id,delivery_key)
);
CREATE INDEX vcs_deliveries_page ON vcs_deliveries(connection_id,received_at DESC,id DESC);
CREATE INDEX vcs_deliveries_queued ON vcs_deliveries(received_at,id) WHERE status='queued';

CREATE TABLE vcs_jobs (
  connection_id uuid NOT NULL REFERENCES vcs_connections ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('check','sync')),
  status text NOT NULL CHECK (status IN ('queued','running','retrying','completed','failed')),
  next_at timestamptz,
  lease uuid,
  attempts integer NOT NULL DEFAULT 0,
  error text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(connection_id,kind)
);
CREATE INDEX vcs_jobs_ready ON vcs_jobs(next_at) WHERE next_at IS NOT NULL;
