CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_kanban_column_rank_page ON issues(project_id,status_id,board_rank,id)
  WHERE deleted_at IS NULL;
