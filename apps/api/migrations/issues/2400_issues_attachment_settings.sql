CREATE TABLE issue_attachment_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  max_bytes integer CHECK (max_bytes > 0),
  thumbnails boolean NOT NULL DEFAULT true,
  zip_enabled boolean NOT NULL DEFAULT true
);

INSERT INTO issue_attachment_settings DEFAULT VALUES;

ALTER TABLE issue_attachments ADD COLUMN sealed boolean NOT NULL DEFAULT false;
ALTER TABLE issue_attachments ALTER COLUMN sealed SET DEFAULT true;
