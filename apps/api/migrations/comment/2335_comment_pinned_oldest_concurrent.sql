CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_comments_pinned_oldest ON issue_comments(issue_id,pinned_at DESC NULLS LAST,created_at,id);
