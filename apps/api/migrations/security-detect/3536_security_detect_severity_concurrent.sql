CREATE INDEX CONCURRENTLY IF NOT EXISTS security_detect_alert_severity ON security_detect_alerts(severity,created_at DESC,id DESC);
