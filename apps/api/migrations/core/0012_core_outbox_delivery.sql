ALTER TABLE outbox_events
  ADD COLUMN writer_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX outbox_delivery_order ON outbox_events(writer_xid, position);
CREATE INDEX outbox_retention_order ON outbox_events(created_at, position);

-- Previous checkpoints belonged to transient OS processes, not logical subscribers.
TRUNCATE outbox_consumers;
ALTER TABLE outbox_consumers
  ADD COLUMN writer_xid xid8 NOT NULL DEFAULT '0',
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN retry_at timestamptz;
CREATE TABLE outbox_dead_letters (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL,
  error text NOT NULL,
  failed_at timestamptz NOT NULL DEFAULT now()
);
