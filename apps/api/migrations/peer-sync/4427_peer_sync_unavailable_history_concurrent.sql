CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_project_unavailable_history ON peer_sync_bindings(site_id,remote_id) INCLUDE(id) WHERE state='remote-unavailable';
