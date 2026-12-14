CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_start_date ON issues(start_date)
  WHERE start_date IS NOT NULL AND deleted_at IS NULL;
