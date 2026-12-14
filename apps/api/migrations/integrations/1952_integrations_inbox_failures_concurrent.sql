CREATE INDEX CONCURRENTLY IF NOT EXISTS integrations_inbox_failures ON mail_inbox_logs(at) WHERE status='error';
