CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_resource_search ON issue_remote_links USING gin
  (to_tsvector('pg_catalog.russian',coalesce(data->'object'->>'title','')||' '||coalesce(data->'object'->>'summary','')));
