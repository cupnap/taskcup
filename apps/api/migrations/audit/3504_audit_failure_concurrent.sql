CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_failure_time ON audit_entries(at DESC,id DESC) WHERE outcome='failure';
