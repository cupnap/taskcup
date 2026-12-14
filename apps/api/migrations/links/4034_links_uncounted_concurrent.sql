CREATE INDEX CONCURRENTLY IF NOT EXISTS links_remote_uncounted ON issue_remote_links(id) INCLUDE (issue_id,kind) WHERE NOT counted;
