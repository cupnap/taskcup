CREATE INDEX CONCURRENTLY IF NOT EXISTS import_issue_sources_prefix ON import_issue_sources(source text_pattern_ops);
