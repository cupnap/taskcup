-- Background backfills fill existing rows in portions after a migration changed the schema.
-- A migration inserts its row; completed_at marks the moment readers may rely on the new data.
CREATE TABLE core_backfills (
  name text PRIMARY KEY,
  last_id uuid,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
