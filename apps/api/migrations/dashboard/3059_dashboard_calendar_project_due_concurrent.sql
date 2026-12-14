CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_calendar_project_due ON issues(project_id,due_date,number)
  WHERE due_date IS NOT NULL AND deleted_at IS NULL;
