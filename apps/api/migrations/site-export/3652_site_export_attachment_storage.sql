CREATE TABLE site_export_attachment_storage (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation uuid NOT NULL
);
