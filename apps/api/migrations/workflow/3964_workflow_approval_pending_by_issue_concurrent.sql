CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_approval_pending_by_issue ON workflow_approval_rounds(project_id,issue_id) WHERE state='pending';
