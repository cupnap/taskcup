CREATE INDEX CONCURRENTLY IF NOT EXISTS query_documents_comment_terms ON query_documents USING gin(terms) WHERE is_comment;
