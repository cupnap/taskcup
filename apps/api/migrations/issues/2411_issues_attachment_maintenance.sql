ALTER TABLE issue_attachments
  ADD COLUMN key_id text,
  ADD COLUMN thumbnail_key_id text,
  ADD COLUMN thumbnail_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN rotation_due_at timestamptz NOT NULL DEFAULT '-infinity';

ALTER TABLE issue_attachment_s3_objects ADD COLUMN object_key text;
CREATE TABLE issue_attachment_s3_retired_objects (
  store_id uuid NOT NULL REFERENCES issue_attachment_s3_stores,
  object_key text NOT NULL,
  key_id text NOT NULL,
  due_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, object_key)
);
CREATE INDEX issue_attachment_s3_retired_queue ON issue_attachment_s3_retired_objects(due_at);

ALTER TABLE issue_attachment_settings ADD COLUMN rotation_target text;
