CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_retention_order ON automation_runs
  ((coalesce(finished_at,created_at)),id) WHERE status<>'queued';
