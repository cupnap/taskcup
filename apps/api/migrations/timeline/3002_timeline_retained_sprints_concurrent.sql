CREATE INDEX CONCURRENTLY IF NOT EXISTS timeline_retained_sprints ON board_sprint_history(issue_id,project_id,entered_at DESC,id DESC)
  WHERE left_at IS NULL OR exit_outcome IN ('done_at_completion','carried_over');
