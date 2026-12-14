CREATE SEQUENCE observability_log_revision;
CREATE TABLE observability_log_levels (
  component text PRIMARY KEY CHECK (component IN ('application','http','database','outbox','tql','deliveries')),
  level text NOT NULL CHECK (level IN ('error','warn','info','debug','off')),
  revision bigint NOT NULL DEFAULT nextval('observability_log_revision')
);

CREATE TABLE observability_alert_watermark (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  sampled_at timestamptz NOT NULL
);

CREATE TABLE observability_replica_samples (
  replica_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  signals jsonb NOT NULL
);

CREATE TABLE observability_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  check_name text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('warning','critical')),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz,
  resolved_at timestamptz
);
CREATE UNIQUE INDEX observability_alert_active ON observability_alerts(check_name) WHERE resolved_at IS NULL;
CREATE INDEX observability_alert_page ON observability_alerts(opened_at DESC,id DESC);
CREATE INDEX observability_alert_retention ON observability_alerts(resolved_at,id) WHERE resolved_at IS NOT NULL;

CREATE TABLE observability_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credential_id uuid REFERENCES api_tokens ON DELETE CASCADE,
  project_ids uuid[] NOT NULL,
  since timestamptz,
  scheduled_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','cancelled','failed')),
  cursor uuid,
  row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until timestamptz,
  failure text CHECK (failure IN ('access','limit','processing'))
);
CREATE INDEX observability_export_owner ON observability_exports(owner_id,created_at DESC,id DESC);
CREATE INDEX observability_export_pending ON observability_exports(scheduled_at,id) WHERE state IN ('queued','running');
CREATE INDEX observability_export_expiry ON observability_exports(finished_at,id) WHERE finished_at IS NOT NULL;

CREATE TABLE observability_export_issues (
  export_id uuid NOT NULL REFERENCES observability_exports ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  PRIMARY KEY (export_id,issue_id)
);
