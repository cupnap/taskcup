CREATE INDEX CONCURRENTLY IF NOT EXISTS site_export_project_upload_attachment_chunks ON site_export_project_upload_records(
  upload_id,(record->'data'->>'id'),((record->'data'->>'offset')::integer)
) WHERE record->>'kind'='attachmentChunk';
