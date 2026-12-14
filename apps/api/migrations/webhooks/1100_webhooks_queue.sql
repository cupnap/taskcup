CREATE TABLE webhook_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users,
  actor_id uuid NOT NULL REFERENCES users,
  name text NOT NULL,
  url text NOT NULL,
  events text[] NOT NULL,
  tql text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','disabled','paused')),
  pause_reason text CHECK (pause_reason IN ('owner_access','actor_access','endpoint_gone','continuous_failures')),
  previous_secret_until timestamptz,
  failure_since timestamptz,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_claimed_at timestamptz,
  revision bigint NOT NULL DEFAULT 1,
  queue_generation bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX webhook_scope_name ON webhook_subscriptions(project_id,name,id);
CREATE INDEX webhook_active_scope ON webhook_subscriptions(project_id,created_at) WHERE state='active';

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  subscription_id uuid NOT NULL REFERENCES webhook_subscriptions ON DELETE CASCADE,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  event_at timestamptz NOT NULL,
  project_id uuid,
  actor_id uuid,
  targets jsonb NOT NULL,
  issue_ids uuid[] NOT NULL DEFAULT '{}',
  source_xid xid8,
  replay_of uuid,
  queue_generation bigint NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','retry','delivered','failed','cancelled','skipped')),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_count int NOT NULL DEFAULT 0,
  worker_pid int,
  error_code text,
  response_code int,
  UNIQUE (subscription_id,event_id,replay_of),
  CHECK ((status='running')=(worker_pid IS NOT NULL))
);
CREATE UNIQUE INDEX webhook_event_once ON webhook_deliveries(subscription_id,event_id) WHERE replay_of IS NULL;
CREATE INDEX webhook_delivery_due ON webhook_deliveries(subscription_id,available_at,sequence)
  WHERE status IN ('pending','retry');
CREATE INDEX webhook_delivery_inflight ON webhook_deliveries(subscription_id,sequence) WHERE status='running';
CREATE INDEX webhook_stream_order ON webhook_deliveries USING gin(issue_ids)
  WHERE status IN ('pending','retry','running');
CREATE INDEX webhook_delivery_log ON webhook_deliveries(subscription_id,created_at DESC,id DESC);
CREATE INDEX webhook_delivery_status_log ON webhook_deliveries(subscription_id,status,created_at DESC,id DESC);
CREATE INDEX webhook_delivery_expired ON webhook_deliveries(finished_at,id) WHERE finished_at IS NOT NULL;

CREATE TABLE webhook_attempts (
  delivery_id uuid NOT NULL REFERENCES webhook_deliveries ON DELETE CASCADE,
  number int NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  request_headers jsonb NOT NULL DEFAULT '{}',
  request_body text,
  response_code int,
  response_body text,
  error_code text,
  PRIMARY KEY (delivery_id,number)
);

-- Associate each change with its producing outbox transaction without rewriting existing history.
ALTER TABLE issue_history ADD COLUMN webhook_writer xid8;
ALTER TABLE issue_history ALTER COLUMN webhook_writer SET DEFAULT pg_current_xact_id();
