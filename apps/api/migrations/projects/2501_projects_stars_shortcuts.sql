CREATE TABLE project_stars (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id,project_id)
);
CREATE INDEX project_stars_by_project ON project_stars(project_id);

CREATE TABLE project_shortcuts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  url text NOT NULL
);
CREATE INDEX project_shortcuts_by_project ON project_shortcuts(project_id,name,id);
