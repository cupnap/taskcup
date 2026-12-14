CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_approval_pending_groups ON workflow_approval_rounds USING gin(source_group_ids) WHERE state='pending';
