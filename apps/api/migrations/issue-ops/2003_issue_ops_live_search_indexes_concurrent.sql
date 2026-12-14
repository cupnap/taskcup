CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_labels_replacement ON issues USING gin(labels)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issues_fts_replacement ON issues USING gin(query_document)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issue_title_prefix_replacement ON issues USING gin(query_title_document)
  WHERE deleted_at IS NULL AND archived_at IS NULL;
