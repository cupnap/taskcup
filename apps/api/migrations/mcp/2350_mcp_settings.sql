CREATE TABLE mcp_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  version integer NOT NULL DEFAULT 1,
  groups text[] NOT NULL DEFAULT ARRAY['read','search','write'],
  allow_api_tokens boolean NOT NULL DEFAULT true,
  allowed_domains text[] NOT NULL DEFAULT '{}'
);
INSERT INTO mcp_settings DEFAULT VALUES;

CREATE TABLE mcp_sessions (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credential uuid NOT NULL,
  version text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX mcp_sessions_expiry ON mcp_sessions(expires_at);

CREATE TABLE mcp_budgets (
  subject text PRIMARY KEY,
  spent integer NOT NULL,
  reset_at timestamptz NOT NULL
);
CREATE INDEX mcp_budgets_expiry ON mcp_budgets(reset_at);
ALTER TABLE audit_entries DROP CONSTRAINT audit_entries_via_check,
  ADD CONSTRAINT audit_entries_via_check CHECK(via IN ('session','token','service','plugin','system','mcp')) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.audit_entries.via','audit_entries','audit_entries_via_check');
