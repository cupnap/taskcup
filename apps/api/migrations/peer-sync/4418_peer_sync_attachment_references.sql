ALTER TABLE peer_sync_items ADD COLUMN document_reference text;
CREATE TABLE peer_project_documents (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  PRIMARY KEY(site_id,binding_id)
);
