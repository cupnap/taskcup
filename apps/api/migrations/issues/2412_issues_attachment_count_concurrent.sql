CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_attachment_count ON issues(project_id,attachment_count) WHERE deleted_at IS NULL;
