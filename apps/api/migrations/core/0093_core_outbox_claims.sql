CREATE TABLE outbox_claims (
  consumer text NOT NULL REFERENCES outbox_consumers(consumer) ON DELETE CASCADE,
  lane text NOT NULL CHECK (lane IN ('live', 'replay')),
  backend_pid integer NOT NULL,
  backend_started_at timestamptz NOT NULL,
  replica text NOT NULL,
  acquired_at timestamptz NOT NULL,
  event_id uuid NOT NULL,
  PRIMARY KEY (consumer, lane)
);
