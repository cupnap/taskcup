CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_area_time ON audit_entries(taskcup_audit_area(action,route),at DESC,id DESC);
