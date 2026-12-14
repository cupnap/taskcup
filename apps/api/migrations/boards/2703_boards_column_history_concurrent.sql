CREATE INDEX CONCURRENTLY IF NOT EXISTS boards_status_history ON issue_history(issue_id,created_at DESC,id DESC) INCLUDE (old_value,new_value) WHERE field='statusId';
