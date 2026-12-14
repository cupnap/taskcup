CREATE INDEX CONCURRENTLY IF NOT EXISTS site_export_project_upload_record_kinds ON site_export_project_upload_records(
  upload_id,(record->>'kind'),position
);
