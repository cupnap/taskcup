ALTER TABLE site_export_project_import_workspace ADD COLUMN saved_catalogue jsonb NOT NULL DEFAULT '{}';

CREATE TABLE site_export_project_import_people (
  job_id uuid NOT NULL REFERENCES site_export_project_imports(id) ON DELETE CASCADE,
  source text NOT NULL,
  destination uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (job_id,source)
);
