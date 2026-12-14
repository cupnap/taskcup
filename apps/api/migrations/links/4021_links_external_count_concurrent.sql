CREATE INDEX CONCURRENTLY IF NOT EXISTS links_external_count_order ON issues(project_id,external_link_count,id)
  WHERE deleted_at IS NULL;
