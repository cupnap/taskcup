CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_approval_search_roster ON workflow_approval_search USING gin(approver_ids);
