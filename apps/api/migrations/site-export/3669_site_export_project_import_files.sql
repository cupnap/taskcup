CREATE TABLE site_export_project_import_files (
  job_id uuid NOT NULL REFERENCES site_export_project_imports(id) ON DELETE CASCADE,
  source uuid NOT NULL,
  destination uuid NOT NULL,
  PRIMARY KEY (job_id,source)
);
