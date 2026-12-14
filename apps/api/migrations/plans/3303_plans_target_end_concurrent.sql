CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_target_end_order ON issues(target_end,id)
WHERE deleted_at IS NULL;
