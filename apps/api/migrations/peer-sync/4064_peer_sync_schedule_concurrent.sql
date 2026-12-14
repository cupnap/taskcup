CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_sync_bindings_schedule ON peer_sync_bindings(site_id,sync_ready_at,id)
  WHERE sync_ready_at IS NOT NULL;
