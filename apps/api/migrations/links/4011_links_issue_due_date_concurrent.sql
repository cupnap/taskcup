CREATE INDEX CONCURRENTLY IF NOT EXISTS links_issue_due_date ON issues(project_id,due_date,id)
  WHERE deleted_at IS NULL AND archived_at IS NULL AND due_date IS NOT NULL;
