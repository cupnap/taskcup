-- One alert covers several files of an author in an issue: it remembers which of them is still unchecked,
-- and why, so a restart of one file does not close the alert for the others.
ALTER TABLE security_detect_dlp_findings
  ADD COLUMN attachment_id uuid,
  ADD COLUMN unscanned text;
