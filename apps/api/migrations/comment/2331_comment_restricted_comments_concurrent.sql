CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_comments_restricted ON issue_comments(id) WHERE visibility_kind<>'public';
