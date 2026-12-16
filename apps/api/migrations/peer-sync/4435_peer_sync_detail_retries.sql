CREATE TABLE peer_project_detail_retries (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comment','attachment','worklog')),
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  retry_at timestamptz NOT NULL,
  PRIMARY KEY(binding_id,kind)
);
CREATE INDEX peer_project_detail_retry_turn ON peer_project_detail_retries(site_id,retry_at);
