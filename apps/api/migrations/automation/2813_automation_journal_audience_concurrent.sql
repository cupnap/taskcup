CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_restricted_project ON automation_runs(project_id,rule_id)
  INCLUDE(rule_project_id) WHERE worklog_restriction IS NOT NULL;
