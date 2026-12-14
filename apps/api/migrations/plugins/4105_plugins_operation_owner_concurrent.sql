CREATE INDEX CONCURRENTLY IF NOT EXISTS plugin_operations_pending_by_key ON plugin_operations (key, sequence, available_at) WHERE status='pending';
