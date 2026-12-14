CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issue_title_terms ON issues USING gin(query_title_document);
