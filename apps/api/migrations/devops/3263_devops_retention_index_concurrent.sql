CREATE INDEX CONCURRENTLY IF NOT EXISTS devops_records_retention ON devops_records(retained_at, id);
