CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_entries_sync_idx ON worklog_entries(updated_at NULLS FIRST,id NULLS FIRST);
