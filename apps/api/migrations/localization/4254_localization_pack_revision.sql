ALTER TABLE admin_site_settings ADD COLUMN language_packs_version integer NOT NULL DEFAULT 1;
UPDATE admin_site_settings SET language_packs_version = version WHERE singleton;
