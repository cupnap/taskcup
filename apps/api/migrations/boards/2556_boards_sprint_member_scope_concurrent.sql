CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_sprint_member_scope ON issues(board_sprint_id,project_id,archived_at,security_level_id) WHERE board_sprint_id IS NOT NULL AND deleted_at IS NULL;
