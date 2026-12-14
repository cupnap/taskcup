CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_form_count ON issues(project_id,form_count,id)
  WHERE deleted_at IS NULL AND form_count IS NOT NULL;
