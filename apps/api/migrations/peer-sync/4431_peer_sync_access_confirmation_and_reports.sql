ALTER TABLE peer_project_passes ADD COLUMN confirmed_unrestricted boolean NOT NULL DEFAULT false;
ALTER TABLE peer_project_reports
  ADD COLUMN remote_issue_id text,
  ADD COLUMN remote_issue_key text,
  ADD COLUMN size_bytes bigint,
  ADD COLUMN warning_codes text[];
