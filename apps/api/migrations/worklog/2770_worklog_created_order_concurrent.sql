CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_entries_created ON worklog_entries(issue_id,created_at,id);
