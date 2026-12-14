CREATE INDEX CONCURRENTLY IF NOT EXISTS security_detect_alert_retention ON security_detect_alerts(updated_at,id);
