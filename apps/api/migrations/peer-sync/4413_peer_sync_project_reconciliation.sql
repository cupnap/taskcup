CREATE TABLE peer_project_snapshot_members (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_id text NOT NULL,
  PRIMARY KEY(site_id,remote_id)
);
CREATE TABLE peer_project_links (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_from text NOT NULL,
  remote_to text NOT NULL,
  link_type text NOT NULL,
  PRIMARY KEY(site_id,remote_from,remote_to,link_type)
);
ALTER TABLE peer_project_detail_pages ADD COLUMN site_id uuid REFERENCES peer_project_passes ON DELETE CASCADE;
CREATE INDEX peer_project_detail_turn ON peer_project_detail_pages(site_id,binding_id,kind);
ALTER TABLE peer_sync_items ADD COLUMN project_hash text;
