CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_calendar_project_resolved ON issues(project_id,resolved_at)
  WHERE resolved_at IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL;
