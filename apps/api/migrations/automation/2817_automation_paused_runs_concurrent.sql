CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_paused ON automation_runs(rule_id,rule_version)
  WHERE status='queued' AND checkpoint IS NOT NULL;
