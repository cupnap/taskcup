CREATE TABLE site_export_project_lanes (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  served_at timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX site_export_project_lane_order ON site_export_project_lanes(served_at,project_id);

CREATE TABLE site_export_project_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES site_export_project_lanes(project_id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential jsonb NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
  installed_revision text,
  workflow jsonb NOT NULL,
  configuration_entry jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event jsonb NOT NULL,
  moves jsonb NOT NULL,
  step int NOT NULL DEFAULT 0,
  cursor uuid,
  attempts int NOT NULL DEFAULT 0,
  processed int NOT NULL DEFAULT 0,
  total int NOT NULL,
  error_code text,
  CHECK (processed BETWEEN 0 AND total),
  UNIQUE(project_id,actor_id,fingerprint,revision)
);
CREATE UNIQUE INDEX site_export_project_one_active_import ON site_export_project_imports(project_id) WHERE state IN ('queued','running');
CREATE INDEX site_export_project_ready_import ON site_export_project_imports(ready_at,project_id) WHERE state IN ('queued','running');
CREATE INDEX site_export_project_import_expiry ON site_export_project_imports(created_at,id) WHERE state IN ('failed','completed');

CREATE TABLE site_export_project_import_items (
  job_id uuid NOT NULL REFERENCES site_export_project_imports(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  source_number int NOT NULL,
  input jsonb NOT NULL,
  issue_id uuid REFERENCES issues(id) ON DELETE SET NULL,
  PRIMARY KEY(job_id,id),
  UNIQUE(job_id,source_number)
);
