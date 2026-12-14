CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_legacy_owner ON mail_delivery(available_at,id) WHERE queue_owner IS NULL AND state IN ('queued','retry');
