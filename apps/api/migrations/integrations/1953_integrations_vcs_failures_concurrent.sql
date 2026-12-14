CREATE INDEX CONCURRENTLY IF NOT EXISTS integrations_vcs_failures ON vcs_deliveries(processed_at) WHERE status='failed';
