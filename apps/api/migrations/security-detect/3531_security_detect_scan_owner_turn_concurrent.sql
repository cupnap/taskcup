CREATE INDEX CONCURRENTLY IF NOT EXISTS security_detect_scan_owner_turn ON security_detect_scan_owners(next_turn_at,last_dispatch,project_id) WHERE next_turn_at IS NOT NULL;
