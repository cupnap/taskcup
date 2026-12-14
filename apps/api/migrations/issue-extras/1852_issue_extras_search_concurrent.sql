CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_properties_by_key ON issue_properties(key,issue_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_environment_fts ON issues USING gin(to_tsvector('pg_catalog.russian',environment))
  WHERE environment IS NOT NULL;
