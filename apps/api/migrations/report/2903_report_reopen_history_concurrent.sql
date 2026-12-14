CREATE INDEX CONCURRENTLY IF NOT EXISTS report_reopen_history ON issue_history(issue_id,created_at)
  WHERE field='resolvedAt' AND (new_value IS NULL OR new_value='null'::jsonb);
