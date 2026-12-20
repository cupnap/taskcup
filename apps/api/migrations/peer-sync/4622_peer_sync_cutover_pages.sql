-- Pages of the issue inventory read before disconnecting. A source that limits requests is read over several attempts.
CREATE TABLE peer_project_cutover_pages (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  page integer NOT NULL,
  ids text[] NOT NULL,
  next text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(site_id,page)
);
