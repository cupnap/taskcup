CREATE INDEX CONCURRENTLY IF NOT EXISTS board_sprints_history_project ON board_sprint_history(sprint_id,project_id)
  WHERE left_at IS NULL OR exit_outcome IN ('done_at_completion','carried_over');
