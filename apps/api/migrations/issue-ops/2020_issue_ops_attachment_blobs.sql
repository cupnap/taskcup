ALTER TABLE issue_attachments ADD COLUMN blob_id uuid;
CREATE TABLE issue_ops_attachment_cleanup (
  attachment_id uuid PRIMARY KEY,
  blob_id uuid NOT NULL
);
