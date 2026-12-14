CREATE INDEX CONCURRENTLY IF NOT EXISTS permission_extension_rules_by_principals ON permission_extension_rules USING gin(principals);
