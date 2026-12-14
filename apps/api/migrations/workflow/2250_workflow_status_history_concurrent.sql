CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_history_workflow_status ON issue_history(issue_id, created_at DESC, id DESC)
  INCLUDE (old_value) WHERE field='statusId';
