ALTER TABLE import_settings
  ADD COLUMN max_unpacked_bytes bigint NOT NULL DEFAULT 268435456 CHECK (max_unpacked_bytes BETWEEN 1048576 AND 17179869184),
  ADD COLUMN max_sheet_rows integer NOT NULL DEFAULT 1048576 CHECK (max_sheet_rows BETWEEN 1 AND 1048576);
