CREATE TABLE plugin_objects (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  key text NOT NULL,
  content bytea NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  size integer GENERATED ALWAYS AS (octet_length(content)) STORED,
  bytes integer GENERATED ALWAYS AS (48 + octet_length(key) + octet_length(content)) STORED,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (installation_id, key)
);
