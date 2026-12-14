CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issues_created_global ON issues(created_at DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
