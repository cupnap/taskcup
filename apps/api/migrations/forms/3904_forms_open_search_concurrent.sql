CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_open_form_count ON issues(project_id,open_form_count,id)
  WHERE deleted_at IS NULL AND open_form_count IS NOT NULL;
