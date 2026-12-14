ALTER TABLE incident_connections
  ADD COLUMN sentry_rule jsonb,
  ADD COLUMN sentry_reconnect_required boolean NOT NULL DEFAULT false;

-- Existing integrations retain their existing automatic creation behavior.
UPDATE incident_connections SET sentry_rule='{"projects":[],"levels":[],"minOccurrences":1}'
  WHERE provider='sentry';

ALTER TABLE incident_records
  ADD COLUMN sentry_alert_count integer NOT NULL DEFAULT 0,
  ADD COLUMN sentry_assignment_at timestamptz;

CREATE TABLE incident_sentry_deliveries (
  connection_id uuid NOT NULL REFERENCES incident_connections(id) ON DELETE CASCADE,
  fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
  PRIMARY KEY (connection_id,fingerprint)
);

CREATE TABLE incident_sentry_comments (
  connection_id uuid NOT NULL,
  external_id text NOT NULL,
  remote_id text,
  comment_id uuid NOT NULL,
  origin text NOT NULL CHECK (origin IN ('taskcup','sentry')),
  last_seen timestamptz NOT NULL DEFAULT statement_timestamp(),
  exported_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id,external_id,comment_id),
  UNIQUE (connection_id,external_id,remote_id),
  FOREIGN KEY (connection_id,external_id) REFERENCES incident_records(connection_id,external_id) ON DELETE CASCADE
);
