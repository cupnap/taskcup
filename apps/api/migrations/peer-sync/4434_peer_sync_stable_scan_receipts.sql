CREATE TABLE peer_project_snapshot_pages (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  page integer NOT NULL CHECK (page >= 0),
  members text[] NOT NULL,
  PRIMARY KEY (site_id,page)
);

ALTER TABLE peer_project_issue_versions ADD COLUMN empty_history_revision text;

ALTER TABLE peer_project_passes ADD COLUMN snapshot_completed boolean NOT NULL DEFAULT false;
UPDATE peer_project_passes SET snapshot_completed=true WHERE phase='changes';
