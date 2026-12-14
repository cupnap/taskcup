CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_rules_folder ON automation_rules(folder,name,id) WHERE NOT deleted;
