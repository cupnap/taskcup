CREATE INDEX CONCURRENTLY IF NOT EXISTS links_page_count_order ON issues(project_id,linked_page_count,id)
  WHERE deleted_at IS NULL;
