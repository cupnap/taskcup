CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_project_security_level ON issues(project_id,security_level_id,number,id) INCLUDE (author_id,assignee_id) WHERE deleted_at IS NULL;
