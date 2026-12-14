CREATE INDEX CONCURRENTLY IF NOT EXISTS board_open_sprint_subtasks ON board_sprint_history(sprint_id,issue_id) WHERE left_at IS NULL AND subtask;
