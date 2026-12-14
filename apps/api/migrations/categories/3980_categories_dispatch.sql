CREATE SEQUENCE category_transfer_dispatch;
CREATE TABLE category_transfer_owners (
  actor_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  last_dispatch bigint NOT NULL
);
DROP INDEX category_transfers_ready;
ALTER TABLE category_transfers DROP COLUMN last_batch_at;
CREATE INDEX category_transfers_ready ON category_transfers(ready_at,created_at,id) WHERE state IN ('queued','running');
