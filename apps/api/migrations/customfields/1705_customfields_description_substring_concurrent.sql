CREATE INDEX CONCURRENTLY IF NOT EXISTS query_issue_description_substring ON query_issue_substrings USING gin(description gin_trgm_ops);
