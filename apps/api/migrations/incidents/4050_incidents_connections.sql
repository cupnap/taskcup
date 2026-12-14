CREATE TABLE incident_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('sentry','pagerduty','datadog','new-relic')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  type_id uuid REFERENCES issue_types ON DELETE SET NULL,
  resolved_status_id uuid REFERENCES issue_statuses ON DELETE SET NULL,
  reopened_status_id uuid REFERENCES issue_statuses ON DELETE SET NULL,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  delivery_revision integer NOT NULL DEFAULT 1,
  CONSTRAINT incident_distinct_statuses CHECK (resolved_status_id <> reopened_status_id)
);
CREATE INDEX incident_connections_project ON incident_connections(project_id,lower(name),id);

CREATE TABLE incident_records (
  connection_id uuid NOT NULL REFERENCES incident_connections ON DELETE CASCADE,
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 200),
  issue_id uuid REFERENCES issues ON DELETE SET NULL,
  linked boolean NOT NULL DEFAULT false,
  state text NOT NULL CHECK (state IN ('open','resolved')),
  occurred_at timestamptz NOT NULL,
  receipt_number bigint NOT NULL,
  PRIMARY KEY (connection_id,external_id)
);
CREATE INDEX incident_records_issue ON incident_records(issue_id) WHERE issue_id IS NOT NULL;

CREATE TABLE incident_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  connection_id uuid NOT NULL REFERENCES incident_connections ON DELETE CASCADE,
  project_id uuid NOT NULL,
  connection_revision integer NOT NULL,
  delivery_hash text NOT NULL CHECK (length(delivery_hash)=64),
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  processed_at timestamptz,
  outcome text CHECK (outcome IN ('applied','ignored','rejected')),
  UNIQUE (connection_id, delivery_hash)
);
CREATE INDEX incident_receipts_retention ON incident_receipts(received_at,id);
CREATE INDEX incident_receipts_project_pending ON incident_receipts(project_id) WHERE processed_at IS NULL;
