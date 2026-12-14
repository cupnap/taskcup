CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_comments_pinned_newest ON issue_comments(issue_id,pinned_at DESC NULLS LAST,created_at DESC,id DESC);
