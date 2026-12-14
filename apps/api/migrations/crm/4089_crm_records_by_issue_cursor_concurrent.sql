CREATE INDEX CONCURRENTLY IF NOT EXISTS crm_records_by_issue_cursor ON crm_records(project_id,(coalesce(issue_id,target_issue_id)),created_at DESC,id DESC);
