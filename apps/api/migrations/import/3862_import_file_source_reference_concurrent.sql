CREATE INDEX CONCURRENTLY IF NOT EXISTS import_issue_sources_file_reference ON import_issue_sources(project_id, (substring(source FROM 74)))
WHERE source LIKE 'file:%:id:%' AND issue_id IS NOT NULL;
