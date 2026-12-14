CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_security_level_transfer ON issues(security_level_id,id) WHERE security_level_id IS NOT NULL;
