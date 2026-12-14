CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_original_asc ON issues(project_id,worklog_original ASC NULLS LAST,id)
  WHERE deleted_at IS NULL;
