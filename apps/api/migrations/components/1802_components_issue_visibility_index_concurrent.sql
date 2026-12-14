CREATE INDEX CONCURRENTLY IF NOT EXISTS component_count_visibility_exceptions ON issues(project_id,id)
  WHERE deleted_at IS NOT NULL OR security_level_id IS NOT NULL;
