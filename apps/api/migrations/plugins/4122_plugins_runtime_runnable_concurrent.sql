CREATE INDEX CONCURRENTLY IF NOT EXISTS plugin_runtime_runnable_due ON plugin_runtime_jobs(ready_at,installation_id)
  WHERE runnable AND admitted AND state IN ('pending','running');
