CREATE INDEX CONCURRENTLY IF NOT EXISTS links_design_count_order ON issues(project_id,linked_design_count,id)
  WHERE deleted_at IS NULL;
