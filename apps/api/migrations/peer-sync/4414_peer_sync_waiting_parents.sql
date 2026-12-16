CREATE TABLE peer_project_waiting_children (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_id text NOT NULL,
  parent_id text NOT NULL,
  issue jsonb NOT NULL,
  PRIMARY KEY(site_id,remote_id)
);
CREATE INDEX peer_project_waiting_parent ON peer_project_waiting_children(site_id,parent_id,remote_id);
ALTER TABLE peer_sync_items ADD COLUMN project_version text;
