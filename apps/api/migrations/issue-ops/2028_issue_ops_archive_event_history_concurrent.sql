CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_archive_event_history ON issue_history(archive_job_id,webhook_writer,issue_id)
  WHERE archive_job_id IS NOT NULL;
