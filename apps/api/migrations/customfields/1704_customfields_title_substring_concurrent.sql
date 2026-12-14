CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issue_title_substring ON query_issue_substrings USING gin(title gin_trgm_ops);
