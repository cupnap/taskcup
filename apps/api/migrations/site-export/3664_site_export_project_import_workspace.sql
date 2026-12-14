CREATE TABLE site_export_project_import_refs (
  job_id uuid NOT NULL REFERENCES site_export_project_imports(id) ON DELETE CASCADE,
  kind text NOT NULL,
  source uuid NOT NULL,
  destination uuid NOT NULL,
  PRIMARY KEY (job_id,kind,source)
);

CREATE TABLE site_export_project_import_workspace (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  job_id uuid NOT NULL UNIQUE REFERENCES site_export_project_imports(id) ON DELETE CASCADE,
  saved_workflow jsonb NOT NULL,
  saved_counter integer NOT NULL
);
