CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_remaining_sort ON issues(project_id,worklog_remaining DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
