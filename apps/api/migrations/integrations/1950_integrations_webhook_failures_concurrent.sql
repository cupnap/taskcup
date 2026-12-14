CREATE INDEX CONCURRENTLY IF NOT EXISTS integrations_webhook_failures ON webhook_deliveries(finished_at) WHERE status='failed';
