CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_entries_comment_search ON worklog_entries USING gin(comment gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_estimates_original_search ON worklog_estimates(original_seconds,issue_id)
  WHERE original_seconds IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_estimates_remaining_search ON worklog_estimates(remaining_seconds,issue_id)
  WHERE remaining_seconds IS NOT NULL;
