CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_original ON issues(project_id,worklog_original DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
