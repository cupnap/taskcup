CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_legacy_removed_run_meter ON automation_removed_legacy_runs
  (created_at,project_id) INCLUDE(rule_id);
