CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_sprint_members ON issues(board_sprint_id,id) WHERE board_sprint_id IS NOT NULL;
