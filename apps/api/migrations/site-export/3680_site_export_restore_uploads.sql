ALTER TABLE site_export_restore_jobs
  ADD COLUMN uploaded_size_bytes bigint CHECK (uploaded_size_bytes > 0),
  ADD COLUMN upload_received_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN upload_expires_at timestamptz,
  ADD CONSTRAINT site_export_restore_upload_progress CHECK (
    upload_received_bytes >= 0
    AND upload_received_bytes <= coalesce(uploaded_size_bytes,0)
    AND (upload_expires_at IS NULL OR (uploaded_size_bytes IS NOT NULL AND state='queued'))
  );
