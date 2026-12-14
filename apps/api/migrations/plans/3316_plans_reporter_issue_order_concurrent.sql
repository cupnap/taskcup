CREATE INDEX CONCURRENTLY IF NOT EXISTS plans_issues_by_reporter ON issues(project_id,author_id,number)
WHERE deleted_at IS NULL AND archived_at IS NULL;
