CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_sync_field_history ON issue_history(issue_id,field,created_at DESC,id DESC);
