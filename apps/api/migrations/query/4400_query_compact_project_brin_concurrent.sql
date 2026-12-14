CREATE INDEX CONCURRENTLY IF NOT EXISTS query_compact_project_brin ON query_document_issue_rows
  USING brin(project_id) WITH (pages_per_range = 32);
