CREATE TABLE audit_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid NOT NULL,
  via text NOT NULL CHECK (via IN ('session','token','service','plugin','system')),
  credential_id uuid,
  action text NOT NULL,
  object_id uuid,
  project_id uuid,
  ip inet,
  user_agent text NOT NULL,
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome='success'),
  method text NOT NULL,
  route text NOT NULL
);
CREATE INDEX audit_time ON audit_entries(at DESC,id DESC);
CREATE INDEX audit_actor ON audit_entries(actor_id,at DESC,id DESC);
CREATE INDEX audit_project ON audit_entries(project_id,at DESC,id DESC);
CREATE INDEX audit_action ON audit_entries(action,at DESC,id DESC);

-- Lease small batches so independent API replicas share one window.
CREATE TABLE api_token_budgets (
  token_id uuid PRIMARY KEY REFERENCES api_tokens(id) ON DELETE CASCADE,
  reset_at timestamptz NOT NULL,
  spent integer NOT NULL,
  leased integer NOT NULL
);
