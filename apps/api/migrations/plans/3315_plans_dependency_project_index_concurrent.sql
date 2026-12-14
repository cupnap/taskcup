CREATE INDEX CONCURRENTLY IF NOT EXISTS plans_block_links_by_project ON issue_links(plan_source_project_id,id)
INCLUDE (source_id,target_id)
WHERE kind='blocks' AND plan_source_project_id IS NOT NULL;
