CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_votes_by_user ON issue_votes(user_id,issue_id);
