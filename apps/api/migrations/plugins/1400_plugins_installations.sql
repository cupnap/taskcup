CREATE TABLE plugin_installations (
  id uuid PRIMARY KEY, key text UNIQUE NOT NULL, manifest jsonb NOT NULL, enabled boolean NOT NULL,
  account_id uuid UNIQUE NOT NULL REFERENCES users, token_id uuid REFERENCES api_tokens ON DELETE SET NULL,
  project_id uuid REFERENCES projects ON DELETE SET NULL, hook_id uuid REFERENCES webhook_subscriptions ON DELETE SET NULL,
  archive_id uuid, installed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE plugin_operations (
  id uuid PRIMARY KEY, key text NOT NULL, event text NOT NULL, status text NOT NULL,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE, created_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid NOT NULL REFERENCES users, installation_id uuid NOT NULL, manifest jsonb NOT NULL,
  project_id uuid, archive_id uuid, error_code text, attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(), lease uuid, admitted boolean NOT NULL DEFAULT false
);
CREATE INDEX plugin_operations_due ON plugin_operations(available_at,sequence) WHERE status='pending';
CREATE UNIQUE INDEX plugin_install_reservation ON plugin_operations(key) WHERE event IN ('installed','updated') AND status='pending';
