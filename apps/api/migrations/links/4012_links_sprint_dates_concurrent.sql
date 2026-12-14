CREATE INDEX CONCURRENTLY IF NOT EXISTS links_sprint_dates ON board_sprints(project_id,coalesce(end_date,start_date),id)
  WHERE deleted_at IS NULL;
