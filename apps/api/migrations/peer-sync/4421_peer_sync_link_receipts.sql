ALTER TABLE peer_project_links ADD COLUMN reported_by text,
  ADD COLUMN applied boolean NOT NULL DEFAULT false,
  ADD COLUMN withdrawing boolean NOT NULL DEFAULT false,
  ADD COLUMN owned boolean NOT NULL DEFAULT false,
  ADD COLUMN local_link uuid REFERENCES issue_links ON DELETE SET NULL;
CREATE INDEX peer_project_links_owner ON peer_project_links(site_id,reported_by);
CREATE INDEX peer_project_links_local ON peer_project_links(local_link) WHERE local_link IS NOT NULL;
