CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_legacy_webhook_queue ON automation_runs
  ((coalesce(project_id,'00000000-0000-0000-0000-000000000000'::uuid)))
  WHERE queue_owner IS NULL AND status='queued';
