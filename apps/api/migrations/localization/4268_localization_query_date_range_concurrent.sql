CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issues_created_range ON issues(created_at)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
