CREATE INDEX CONCURRENTLY IF NOT EXISTS dashboard_comments_activity ON issue_comments(created_at DESC,id DESC);
