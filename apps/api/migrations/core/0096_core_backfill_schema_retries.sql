ALTER TABLE core_backfills
  ADD COLUMN schema_retry_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN schema_failures integer NOT NULL DEFAULT 0;
