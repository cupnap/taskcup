CREATE INDEX CONCURRENTLY IF NOT EXISTS observability_vcs_failures ON vcs_deliveries(processed_at) WHERE status='failed';
