CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_project_page_replacement ON issues(project_id,number DESC,id DESC)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_status_replacement ON issues(project_id,status_id,number DESC,id DESC)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_board_sprint_replacement ON issues(project_id,board_sprint_id,board_rank)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_kanban_column_rank_page_replacement ON issues(project_id,status_id,board_rank,id)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
