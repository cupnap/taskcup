CREATE TABLE plugin_archives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX plugin_archives_created ON plugin_archives(created_at);
CREATE TABLE plugin_archive_assets (
  archive_id uuid NOT NULL REFERENCES plugin_archives ON DELETE CASCADE,
  path text NOT NULL, media_type text NOT NULL, content bytea NOT NULL,
  PRIMARY KEY(archive_id,path)
);
ALTER TABLE plugin_installations ADD FOREIGN KEY (archive_id) REFERENCES plugin_archives;
CREATE UNIQUE INDEX plugin_installed_archive ON plugin_installations(archive_id) WHERE archive_id IS NOT NULL;
