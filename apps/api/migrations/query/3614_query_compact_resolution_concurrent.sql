CREATE INDEX CONCURRENTLY IF NOT EXISTS query_compact_resolution ON query_document_issue_rows(resolution_id)
  WHERE resolution_id IS NOT NULL;
