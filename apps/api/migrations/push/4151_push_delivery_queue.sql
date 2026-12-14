CREATE TABLE push_delivery_owners (
  owner_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  ready_at timestamptz NOT NULL DEFAULT 'infinity',
  last_served_at timestamptz NOT NULL DEFAULT '-infinity',
  lease uuid,
  lease_until timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX push_delivery_owners_ready ON push_delivery_owners(ready_at,owner_id)
  WHERE ready_at<>'infinity';
CREATE INDEX push_devices_enabled ON push_devices(user_id,created_at) WHERE cardinality(kinds)>0;

CREATE TABLE push_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES push_delivery_owners ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES push_devices ON DELETE CASCADE,
  source_id uuid NOT NULL,
  event_id uuid NOT NULL,
  issue_id uuid,
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','sent','skipped','failed')),
  UNIQUE(device_id,event_id)
);
CREATE INDEX push_deliveries_owner_next ON push_deliveries(owner_id,available_at,id) WHERE state='waiting';
CREATE INDEX push_deliveries_expiry ON push_deliveries(expires_at,id);
