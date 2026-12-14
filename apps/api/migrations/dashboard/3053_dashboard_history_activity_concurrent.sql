CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_history_activity ON issue_history(created_at DESC,id DESC);
