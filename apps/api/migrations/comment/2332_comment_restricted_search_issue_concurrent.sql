CREATE INDEX CONCURRENTLY IF NOT EXISTS query_documents_restricted_issue ON query_documents(issue_id)
  WHERE is_comment AND visibility_kind<>'public';
