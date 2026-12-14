CREATE INDEX CONCURRENTLY IF NOT EXISTS observability_mail_failures ON mail_delivery(completed_at) WHERE state IN ('failed','uncertain');
