CREATE INDEX CONCURRENTLY IF NOT EXISTS query_history_by_actor ON issue_history(actor_id,created_at,issue_id);
