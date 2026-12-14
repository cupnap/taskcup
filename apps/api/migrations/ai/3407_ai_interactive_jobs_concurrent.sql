CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_interactive_jobs_pending ON ai_jobs
  (user_id,id) WHERE feature<>'agent' AND status IN ('queued','running','sending');
