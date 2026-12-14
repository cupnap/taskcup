CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_remaining_asc ON issues(project_id,worklog_remaining ASC NULLS LAST,number,id)
  WHERE deleted_at IS NULL;
