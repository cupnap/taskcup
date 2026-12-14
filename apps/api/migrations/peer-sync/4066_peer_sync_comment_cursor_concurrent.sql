CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_sync_comment_cursor ON query_comment_activity(issue_id,created_at DESC,comment_id DESC);
