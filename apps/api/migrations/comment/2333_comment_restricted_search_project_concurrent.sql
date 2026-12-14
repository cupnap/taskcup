CREATE INDEX CONCURRENTLY IF NOT EXISTS query_documents_restricted_project ON query_documents(visibility_project_id)
  WHERE is_comment AND visibility_kind<>'public';
