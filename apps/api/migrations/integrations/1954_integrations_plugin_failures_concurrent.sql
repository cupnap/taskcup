CREATE INDEX CONCURRENTLY IF NOT EXISTS integrations_plugin_failures ON plugin_operations(created_at) WHERE status='failed';
