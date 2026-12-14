CREATE INDEX CONCURRENTLY IF NOT EXISTS views_comments_by_author ON issue_comments(author_id,created_at DESC,id DESC) INCLUDE(issue_id);
