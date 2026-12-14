CREATE INDEX CONCURRENTLY IF NOT EXISTS views_project_rank_page ON issues (project_id,board_rank,id)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
