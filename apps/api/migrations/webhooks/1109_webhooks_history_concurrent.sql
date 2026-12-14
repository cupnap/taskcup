CREATE INDEX CONCURRENTLY IF NOT EXISTS webhook_issue_changes ON issue_history(issue_id,webhook_writer,created_at,id)
  WHERE webhook_writer IS NOT NULL;
