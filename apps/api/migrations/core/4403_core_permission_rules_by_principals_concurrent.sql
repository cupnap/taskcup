CREATE INDEX CONCURRENTLY IF NOT EXISTS permission_rules_by_principals ON permission_rules USING gin(principals);
