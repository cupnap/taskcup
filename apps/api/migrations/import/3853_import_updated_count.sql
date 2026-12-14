ALTER TABLE import_jobs ADD COLUMN updated integer NOT NULL DEFAULT 0 CHECK (updated >= 0);
