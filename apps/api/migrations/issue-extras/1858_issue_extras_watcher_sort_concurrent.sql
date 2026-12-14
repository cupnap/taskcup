CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_watchers_order ON issues(watchers_count,id) WHERE deleted_at IS NULL;
