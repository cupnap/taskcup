CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_approval_search_sort ON workflow_approval_search(project_id,approver_name,issue_id);
