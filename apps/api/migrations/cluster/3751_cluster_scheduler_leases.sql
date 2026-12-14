CREATE TABLE scheduler_leases (
  name text PRIMARY KEY,
  node_id uuid NOT NULL,
  generation bigint NOT NULL,
  expires_at timestamptz NOT NULL
);
