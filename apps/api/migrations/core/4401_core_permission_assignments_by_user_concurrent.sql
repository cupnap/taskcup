CREATE INDEX CONCURRENTLY IF NOT EXISTS permission_assignments_by_user ON permission_assignments(user_id,project_id) INCLUDE(role_id) WHERE user_id IS NOT NULL;
