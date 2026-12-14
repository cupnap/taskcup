CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_rules_labels ON automation_rules USING gin(labels) WHERE NOT deleted;
