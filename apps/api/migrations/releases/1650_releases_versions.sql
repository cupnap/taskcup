CREATE TABLE release_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '',
  start_date date,
  release_date date,
  released boolean NOT NULL DEFAULT false,
  archived boolean NOT NULL DEFAULT false,
  position integer NOT NULL CHECK (position > 0),
  UNIQUE (project_id,id),
  CONSTRAINT release_versions_position UNIQUE (project_id,position) DEFERRABLE,
  CHECK (start_date IS NULL OR release_date IS NULL OR start_date <= release_date)
);
CREATE UNIQUE INDEX release_versions_name ON release_versions(project_id,lower(name));
CREATE INDEX release_versions_lookup_name ON release_versions(lower(name),project_id);

CREATE TABLE release_issue_versions (
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('fixVersions','affectedVersions')),
  version_id uuid NOT NULL,
  PRIMARY KEY (issue_id,field,version_id),
  FOREIGN KEY (project_id,issue_id) REFERENCES issues(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,version_id) REFERENCES release_versions(project_id,id) ON DELETE CASCADE
);
CREATE INDEX release_issue_versions_by_version ON release_issue_versions(version_id,field,issue_id);
