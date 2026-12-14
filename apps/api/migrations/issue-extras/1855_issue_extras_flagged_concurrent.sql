CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_flagged ON issues(id) WHERE flagged AND deleted_at IS NULL;
