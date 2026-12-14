CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_locked_form_count ON issues(project_id,locked_form_count,id)
  WHERE deleted_at IS NULL AND locked_form_count IS NOT NULL;
