CREATE INDEX CONCURRENTLY IF NOT EXISTS devops_evidence_backlog ON devops_records(id) WHERE NOT evidence_projected;
