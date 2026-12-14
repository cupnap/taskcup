CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_votes_order ON issues(votes_count,id) WHERE deleted_at IS NULL;
