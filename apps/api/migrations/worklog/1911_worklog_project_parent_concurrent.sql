CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_issue_project_parent ON issues(project_id,parent_id,id)
  WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
