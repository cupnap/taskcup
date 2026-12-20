-- A web link the transfer added to an issue. Its version tells a link edited in Taskcup from an untouched one.
CREATE TABLE peer_project_web_links (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  remote_id text NOT NULL,
  link_id uuid NOT NULL,
  link_version integer NOT NULL,
  source_hash text NOT NULL,
  reading_id uuid NOT NULL,
  PRIMARY KEY(binding_id,remote_id)
);
