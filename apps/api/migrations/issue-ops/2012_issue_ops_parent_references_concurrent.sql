CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_parent_references ON issues(parent_id) WHERE parent_id IS NOT NULL;
