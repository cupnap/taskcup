CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_comments_public_presence ON issue_comments(issue_id) WHERE visibility_kind='public';
