CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_webhook_runs_pending ON automation_runs(rule_id)
  WHERE status='queued' AND context->>'event'='webhook';
