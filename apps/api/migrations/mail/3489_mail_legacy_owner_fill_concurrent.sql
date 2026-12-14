CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_legacy_owner_fill ON mail_delivery(id) WHERE queue_owner IS NULL AND state IN ('queued','retry');
