CREATE TABLE outbox_events (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  type text NOT NULL,
  payload jsonb NOT NULL
);
CREATE TABLE outbox_consumers (
  consumer text PRIMARY KEY,
  position bigint NOT NULL
);
