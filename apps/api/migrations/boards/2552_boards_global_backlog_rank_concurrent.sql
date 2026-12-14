CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_global_backlog_rank ON issues(board_rank,id) WHERE deleted_at IS NULL AND board_sprint_id IS NULL;
