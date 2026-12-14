CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_archived_page ON issues(project_id,number DESC,id DESC)
  WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_trash_page ON issues(project_id,number DESC,id DESC)
  WHERE deleted_at IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_trash_root ON issues(trash_root) WHERE trash_root IS NOT NULL;
