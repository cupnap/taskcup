CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_legacy_run_meter ON automation_runs
  (created_at,project_id) INCLUDE(rule_id) WHERE queue_owner IS NULL AND steps>0;
