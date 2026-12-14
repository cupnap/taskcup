CREATE INDEX CONCURRENTLY IF NOT EXISTS report_fix_version_after ON issue_history
  USING gin (report_version_snapshot(new_value) jsonb_path_ops) WHERE field='fixVersions';
