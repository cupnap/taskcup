ALTER TABLE audit_entries
  ADD COLUMN event text,
  ADD COLUMN object_name text;
