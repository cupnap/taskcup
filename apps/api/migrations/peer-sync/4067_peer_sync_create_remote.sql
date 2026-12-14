ALTER TABLE peer_sync_configurations ADD COLUMN creation jsonb;
ALTER TABLE peer_sync_bindings ALTER COLUMN remote_key DROP NOT NULL;
ALTER TABLE peer_sync_bindings ADD COLUMN create_submitted_at timestamptz;

CREATE TABLE peer_sync_create_receipts (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  issue_id uuid NOT NULL UNIQUE REFERENCES issues(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id,actor_id,request_id)
);
