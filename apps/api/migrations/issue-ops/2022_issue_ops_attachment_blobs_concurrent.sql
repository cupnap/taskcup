CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_blob ON issue_attachments(blob_id) WHERE blob_id IS NOT NULL;
