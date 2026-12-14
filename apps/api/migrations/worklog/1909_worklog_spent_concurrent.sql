CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_spent ON issues(project_id,worklog_spent DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
