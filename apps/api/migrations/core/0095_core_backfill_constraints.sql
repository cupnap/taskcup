-- Schema work uses the same durable queue as row backfills. A required-column job
-- creates and validates a temporary CHECK before upgrading the column to NOT NULL.
ALTER TABLE core_backfills
  ADD COLUMN constraint_relation regclass,
  ADD COLUMN constraint_name name,
  ADD COLUMN required_column name,
  ADD COLUMN waits_for text REFERENCES core_backfills(name),
  ADD CHECK ((constraint_relation IS NULL) = (constraint_name IS NULL)),
  ADD CHECK (required_column IS NULL OR constraint_relation IS NOT NULL);
