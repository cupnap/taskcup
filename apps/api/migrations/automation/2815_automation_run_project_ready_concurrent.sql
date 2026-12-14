CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_project_ready ON automation_runs(queue_owner,ready_at,id)
  WHERE status='queued';
