CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_ratio ON issues(project_id,worklog_ratio DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
