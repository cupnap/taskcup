CREATE TABLE incident_sentry_heads (
  connection_id uuid NOT NULL REFERENCES incident_connections(id) ON DELETE CASCADE,
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 200),
  fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
  generation bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (connection_id,external_id)
);
CREATE INDEX incident_sentry_heads_retention ON incident_sentry_heads(updated_at,connection_id,external_id);

DROP TABLE incident_sentry_deliveries;
