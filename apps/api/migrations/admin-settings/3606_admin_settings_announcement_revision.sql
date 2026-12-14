ALTER TABLE admin_site_settings ADD COLUMN banner_version integer NOT NULL DEFAULT 0 CHECK (banner_version>=0);
ALTER TABLE users ADD COLUMN site_banner_dismissed integer CHECK (site_banner_dismissed>0);
UPDATE admin_site_settings SET banner_version=1 WHERE settings->'banner'<>'null'::jsonb;
