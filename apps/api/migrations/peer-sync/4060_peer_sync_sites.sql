CREATE TABLE peer_sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  provider text NOT NULL CHECK (provider IN ('taskcup','jira-cloud','jira-data-center')),
  oauth_peer_id uuid REFERENCES oauth_peers,
  base_url text CHECK (length(base_url) BETWEEN 1 AND 1600),
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  CHECK ((provider='taskcup' AND oauth_peer_id IS NOT NULL AND base_url IS NULL)
         OR (provider<>'taskcup' AND oauth_peer_id IS NULL AND base_url IS NOT NULL)),
  UNIQUE (project_id,oauth_peer_id),
  UNIQUE (project_id,base_url)
);

CREATE INDEX peer_sites_directory ON peer_sites(project_id,name,id);
