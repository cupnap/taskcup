-- Old content hashes cannot be used as an access manifest. Pending exports
-- can be rebuilt from their original request and credential.
DELETE FROM issue_export_file_parts p USING issue_export_jobs j
  WHERE p.job_id=j.id AND j.state IN ('running','completed');
DELETE FROM issue_export_batches b USING issue_export_jobs j
  WHERE b.job_id=j.id AND j.state IN ('running','completed');
UPDATE issue_export_jobs SET state='failed',error_code='EXPORT_ACCESS_CHANGED',
  expires_at=NULL,filename=NULL,file_bytes=0,staged_bytes=0,updated_at=clock_timestamp()
  WHERE state='completed';
UPDATE issue_export_jobs SET state='queued',total=NULL,processed=0,attempts=0,layout=NULL,
  staged_bytes=0,file_bytes=0,rendered_batches=0,widths='{}',assembly_pending=false,
  assembly_id=NULL,ready_at=clock_timestamp(),updated_at=clock_timestamp()
  WHERE state='running';

ALTER TABLE issue_export_batches DROP COLUMN proof, ADD COLUMN access_manifest jsonb;
