CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_parent_type ON issues(type_id,parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_team ON issues(team_id,id) WHERE team_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_hierarchy_links_by_id ON issues(id) WHERE parent_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_live_children_by_id ON issues(parent_id,id)
  WHERE parent_id IS NOT NULL AND deleted_at IS NULL;
