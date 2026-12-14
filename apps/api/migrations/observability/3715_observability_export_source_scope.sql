-- Legacy keys have no CSV. Enforce source scope for new rows without scanning them.
ALTER TABLE observability_export_issues
  ADD COLUMN source_project_id uuid,
  ADD COLUMN source_security_level_id uuid,
  ADD CONSTRAINT observability_export_snapshot_scope
    CHECK (csv_row IS NULL OR source_project_id IS NOT NULL) NOT VALID;
