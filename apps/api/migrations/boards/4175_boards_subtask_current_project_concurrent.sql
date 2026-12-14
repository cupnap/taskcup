CREATE INDEX CONCURRENTLY IF NOT EXISTS board_open_subtasks_by_project ON board_sprint_history(overview_project_id,sprint_id,issue_id)
  WHERE left_at IS NULL AND overview_project_id IS NOT NULL;
