CREATE TABLE external_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  issue_id uuid REFERENCES issues(id) ON DELETE CASCADE,
  url text NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 255),
  kind text NOT NULL CHECK (kind IN ('link','page','design')),
  display text NOT NULL CHECK (display IN ('url','inline','card','embed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (num_nonnulls(project_id,issue_id)=1),
  CHECK (project_id IS NULL OR kind='page')
);

CREATE INDEX external_links_project_page ON external_links(project_id,id) WHERE project_id IS NOT NULL;
CREATE INDEX external_links_issue_page ON external_links(issue_id,id) WHERE issue_id IS NOT NULL;
CREATE INDEX external_links_issue_kind_page ON external_links(issue_id,kind,id) WHERE issue_id IS NOT NULL;
