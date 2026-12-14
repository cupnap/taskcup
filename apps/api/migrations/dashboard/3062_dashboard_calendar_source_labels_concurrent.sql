CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_calendar_source_labels ON issues USING gin(labels)
  WITH (fastupdate=off) WHERE deleted_at IS NULL;
