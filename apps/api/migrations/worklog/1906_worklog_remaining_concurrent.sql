CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_remaining ON issues(project_id,worklog_remaining DESC NULLS LAST,number,id)
  WHERE deleted_at IS NULL;
