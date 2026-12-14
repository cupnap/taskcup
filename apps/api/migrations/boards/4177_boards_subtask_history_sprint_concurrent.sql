CREATE INDEX CONCURRENTLY IF NOT EXISTS board_open_subtasks_by_sprint_project ON board_sprint_history(sprint_id,overview_project_id,issue_id) INCLUDE (subtask)
  WHERE left_at IS NULL AND (subtask OR overview_project_id IS NOT NULL);
