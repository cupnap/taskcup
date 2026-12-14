CREATE INDEX CONCURRENTLY IF NOT EXISTS views_calendar_chronology ON issues(project_id, LEAST(start_date, due_date), id)
  WHERE due_date IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL;
