CREATE INDEX CONCURRENTLY IF NOT EXISTS jira_compat_compact_updated_order ON query_document_issue_rows(project_id,updated_at,id)
WHERE deleted_at IS NULL AND archived_at IS NULL;
