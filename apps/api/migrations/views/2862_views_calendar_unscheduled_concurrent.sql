CREATE INDEX CONCURRENTLY IF NOT EXISTS views_calendar_unscheduled ON issues(project_id, number DESC, id DESC)
  WHERE due_date IS NULL AND deleted_at IS NULL AND archived_at IS NULL;
