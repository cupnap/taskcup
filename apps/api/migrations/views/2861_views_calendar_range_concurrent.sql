CREATE INDEX CONCURRENTLY IF NOT EXISTS views_calendar_range ON issues USING gist (
  project_id, daterange(LEAST(start_date, due_date), due_date, '[]')
) WHERE due_date IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL;
