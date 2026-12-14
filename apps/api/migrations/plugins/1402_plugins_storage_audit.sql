ALTER TABLE plugin_installations ADD COLUMN storage_bytes integer NOT NULL DEFAULT 0
  CHECK (storage_bytes BETWEEN 0 AND 1048576);
CREATE TABLE plugin_storage (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  key text NOT NULL,
  encoded_value text NOT NULL,
  bytes integer GENERATED ALWAYS AS (48 + octet_length(key) + octet_length(encoded_value)) STORED,
  PRIMARY KEY(installation_id,key)
);

CREATE TABLE plugin_request_budgets (
  installation_id uuid PRIMARY KEY REFERENCES plugin_installations ON DELETE CASCADE,
  reset_at timestamptz NOT NULL, spent integer NOT NULL, leased integer NOT NULL
);

ALTER TABLE audit_entries ADD COLUMN plugin_key text;
