CREATE INDEX CONCURRENTLY IF NOT EXISTS boards_visible_issue_lookup ON issues(id) WHERE deleted_at IS NULL AND archived_at IS NULL;
