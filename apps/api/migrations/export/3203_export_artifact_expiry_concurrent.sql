CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_export_artifact_expiry ON issue_export_jobs(expires_at,id)
  WHERE state='completed' AND file_bytes>0;
