CREATE INDEX CONCURRENTLY IF NOT EXISTS query_legacy_status_change_time ON issue_history(created_at,issue_id)
  WHERE field='statusId' AND old_value<>new_value;
