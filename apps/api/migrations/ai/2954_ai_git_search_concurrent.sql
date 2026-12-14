CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_git_search ON vcs_items USING gin (to_tsvector('pg_catalog.russian',title))
  WHERE NOT deleted;
