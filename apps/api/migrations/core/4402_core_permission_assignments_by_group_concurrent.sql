CREATE INDEX CONCURRENTLY IF NOT EXISTS permission_assignments_by_group ON permission_assignments(group_id,project_id) INCLUDE(role_id) WHERE group_id IS NOT NULL;
