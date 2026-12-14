CREATE INDEX CONCURRENTLY IF NOT EXISTS query_deleted_issue_peers ON issues(id) WHERE deleted_at IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issues_by_creator ON issues(creator_id,created_at,id);
