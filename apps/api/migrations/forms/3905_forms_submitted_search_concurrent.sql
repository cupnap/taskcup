CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_submitted_form_count ON issues(project_id,submitted_form_count,id)
  WHERE deleted_at IS NULL AND submitted_form_count IS NOT NULL;
