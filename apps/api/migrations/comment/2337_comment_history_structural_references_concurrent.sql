CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_history_structural_references ON issue_history(issue_id)
  WHERE field IN ('parentId','link');
