CREATE INDEX CONCURRENTLY IF NOT EXISTS report_epic_parent_after ON issue_history
  (new_value,issue_id) WHERE field='parentId';
