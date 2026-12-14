CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_watchers_by_user ON issue_watchers(user_id,issue_id);
