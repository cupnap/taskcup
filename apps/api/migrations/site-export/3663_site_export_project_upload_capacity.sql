ALTER TABLE site_export_project_uploads ADD COLUMN payload_bytes bigint NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0);
