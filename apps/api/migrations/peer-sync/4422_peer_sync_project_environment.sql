ALTER TABLE peer_project_passes ADD COLUMN environment jsonb;

CREATE TABLE peer_project_environment_refs (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  kind text NOT NULL,
  remote_id text NOT NULL,
  local_id uuid NOT NULL,
  baseline jsonb,
  PRIMARY KEY(site_id,kind,remote_id)
);
CREATE TABLE peer_project_environment_values (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  kind text NOT NULL,
  baseline jsonb NOT NULL,
  PRIMARY KEY(binding_id,kind)
);
