CREATE TABLE directory_sync_scim_deactivation_budget (
  source_id uuid PRIMARY KEY REFERENCES directory_sync_sources ON DELETE CASCADE,
  reset_at timestamptz NOT NULL,
  baseline int NOT NULL CHECK (baseline >= 0),
  used int NOT NULL DEFAULT 0 CHECK (used >= 0)
);

CREATE TABLE directory_sync_scim_deactivations (
  source_id uuid NOT NULL REFERENCES directory_sync_scim_deactivation_budget ON DELETE CASCADE,
  user_id uuid NOT NULL,
  PRIMARY KEY (source_id,user_id)
);
