CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_held_issue ON issue_attachments(held_issue_id) WHERE held_issue_id IS NOT NULL;
