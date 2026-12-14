-- Jobs are per project and page (id = SHA-256 of project and key). A result remembers the preview list entries
-- that admitted an internal hop and whether a hop was refused, so a list change drops only the results it affects.
DELETE FROM link_preview_jobs;
ALTER TABLE link_preview_jobs ADD COLUMN key text NOT NULL CHECK (key ~ '^[0-9a-f]{64}$');
ALTER TABLE link_previews
  ADD COLUMN refused boolean NOT NULL DEFAULT false,
  ADD COLUMN entries text[] NOT NULL DEFAULT '{}';
CREATE INDEX link_previews_list_dependent ON link_previews USING gin(entries) WHERE cardinality(entries)>0;
CREATE INDEX link_previews_refused ON link_previews(key) WHERE refused;
