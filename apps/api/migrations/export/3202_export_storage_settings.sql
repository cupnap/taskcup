ALTER TABLE export_settings
  ADD COLUMN max_files_per_owner integer NOT NULL DEFAULT 5 CHECK (max_files_per_owner BETWEEN 1 AND 100),
  ADD COLUMN max_bytes_per_owner bigint NOT NULL DEFAULT 1073741824 CHECK (max_bytes_per_owner BETWEEN 1 AND 1099511627776);
