CREATE INDEX CONCURRENTLY IF NOT EXISTS import_jobs_active_connection ON import_jobs ((remote->>'connectionId'))
  WHERE state IN ('queued','running','ready') AND remote IS NOT NULL;
