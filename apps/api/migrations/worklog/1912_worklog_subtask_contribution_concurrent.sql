CREATE INDEX CONCURRENTLY IF NOT EXISTS worklog_subtask_contribution ON issues(parent_id,id)
  WHERE parent_id IS NOT NULL AND deleted_at IS NULL AND
    (worklog_original IS NOT NULL OR worklog_remaining IS NOT NULL OR worklog_spent IS NOT NULL);
