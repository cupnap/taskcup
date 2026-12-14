CREATE INDEX CONCURRENTLY IF NOT EXISTS report_epic_parent_before ON issue_history
  (old_value,issue_id) WHERE field='parentId';
