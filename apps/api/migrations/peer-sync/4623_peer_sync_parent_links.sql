-- The link the transfer added to a parent outside the project. Its version tells a link edited in Taskcup from an untouched one.
CREATE TABLE peer_project_parent_links (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  parent_id text NOT NULL,
  link_id uuid NOT NULL,
  link_version integer NOT NULL,
  PRIMARY KEY(site_id,issue_id)
);
CREATE INDEX peer_project_parent_links_issue ON peer_project_parent_links(issue_id);
