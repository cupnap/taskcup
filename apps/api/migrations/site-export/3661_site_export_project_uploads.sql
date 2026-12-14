CREATE TABLE site_export_project_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
  header jsonb NOT NULL,
  record_count integer NOT NULL DEFAULT 0 CHECK (record_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  job_id uuid REFERENCES site_export_project_imports(id) ON DELETE SET NULL
);
CREATE INDEX site_export_project_upload_expiry ON site_export_project_uploads(updated_at,id);

CREATE TABLE site_export_project_upload_records (
  upload_id uuid NOT NULL REFERENCES site_export_project_uploads(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  record jsonb NOT NULL,
  PRIMARY KEY(upload_id,position)
);
