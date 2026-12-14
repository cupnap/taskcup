ALTER TABLE outbox_consumers
  ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT statement_timestamp();
CREATE INDEX outbox_consumers_liveness ON outbox_consumers(last_seen_at,consumer);

ALTER TABLE outbox_dead_letters
  ADD COLUMN retry_at timestamptz,
  ADD COLUMN retry_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX outbox_dead_letters_retention ON outbox_dead_letters(failed_at,id);
CREATE INDEX outbox_dead_letters_consumer ON outbox_dead_letters(consumer);
CREATE INDEX outbox_dead_letters_retry
  ON outbox_dead_letters(consumer,retry_at,id) WHERE retry_at IS NOT NULL;
