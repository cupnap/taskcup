ALTER TABLE issue_ops_archive_jobs DROP CONSTRAINT issue_ops_archive_jobs_state_check;
ALTER TABLE issue_ops_archive_jobs ADD CONSTRAINT issue_ops_archive_jobs_state_check
  CHECK (state IN ('queued','running','completed','failed','cancelled'));
