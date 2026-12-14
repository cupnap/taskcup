CREATE INDEX CONCURRENTLY IF NOT EXISTS observability_webhook_due ON webhook_deliveries(available_at,sequence) WHERE status IN ('pending','retry');
