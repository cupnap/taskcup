CREATE INDEX CONCURRENTLY IF NOT EXISTS goal_project_updates_feed ON goal_status_updates(project_id,created_at DESC,id DESC) WHERE goal_id IS NULL;
