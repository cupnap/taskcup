CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_history_non_comment_page ON issue_history(issue_id,created_at DESC,id DESC)
  WHERE NOT (field LIKE 'commentBody.%' OR field LIKE 'commentVisibility.%' OR field LIKE 'commentPin.%');
