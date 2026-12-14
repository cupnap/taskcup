CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_search_issue_order ON issues(created_at DESC NULLS LAST,id)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
