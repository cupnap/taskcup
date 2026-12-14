CREATE INDEX CONCURRENTLY IF NOT EXISTS jira_compat_issue_updated_order ON issues(project_id,updated_at DESC NULLS LAST,id DESC)
WHERE deleted_at IS NULL AND archived_at IS NULL;
