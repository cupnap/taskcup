CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_calendar_project_created_day ON issues(project_id, ((created_at AT TIME ZONE 'UTC')::date), number, created_at)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
