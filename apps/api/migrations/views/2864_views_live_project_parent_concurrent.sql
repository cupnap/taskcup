CREATE INDEX CONCURRENTLY IF NOT EXISTS views_live_project_parent ON issues(project_id, parent_id)
  WHERE parent_id IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL;
