CREATE INDEX CONCURRENTLY IF NOT EXISTS timeline_sprint_windows ON board_sprints(project_id,end_date,start_date)
  WHERE deleted_at IS NULL AND start_date IS NOT NULL AND end_date IS NOT NULL;
