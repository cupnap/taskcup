ALTER TABLE peer_project_waiting_children ADD COLUMN ready boolean NOT NULL DEFAULT false;
ALTER TABLE peer_project_links ADD COLUMN ready boolean NOT NULL DEFAULT false;
CREATE INDEX peer_project_children_ready ON peer_project_waiting_children(site_id,remote_id) WHERE ready;
CREATE INDEX peer_project_links_ready ON peer_project_links(site_id,remote_from,remote_to,link_type) WHERE ready;
CREATE INDEX peer_project_links_waiting_target ON peer_project_links(site_id,remote_to,remote_from) WHERE NOT ready;
UPDATE peer_project_waiting_children w SET ready=true WHERE EXISTS (
  SELECT FROM peer_sync_bindings b WHERE b.site_id=w.site_id AND b.remote_id=w.parent_id AND b.state='synced'
);
UPDATE peer_project_links e SET ready=true WHERE EXISTS (
  SELECT FROM peer_sync_bindings b WHERE b.site_id=e.site_id AND b.remote_id=e.remote_from AND b.state='synced'
) AND EXISTS (
  SELECT FROM peer_sync_bindings b WHERE b.site_id=e.site_id AND b.remote_id=e.remote_to AND b.state='synced'
);
