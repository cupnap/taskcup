CREATE INDEX CONCURRENTLY IF NOT EXISTS security_detect_scan_project_ready ON security_detect_attachment_scans(project_id,ready_at,attachment_id) WHERE status='queued';
