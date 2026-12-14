CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_legacy_run_dispatch_order ON automation_runs
  (ready_at,id) WHERE queue_owner IS NULL AND status='queued';
