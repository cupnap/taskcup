CREATE INDEX CONCURRENTLY IF NOT EXISTS report_fix_version_before ON issue_history
  USING gin (report_version_snapshot(old_value) jsonb_path_ops) WHERE field='fixVersions';
