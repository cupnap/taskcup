CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_issue_status_move ON issues(project_id,status_id,type_id,id);
