CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  lead_id uuid NOT NULL REFERENCES users(id),
  archived boolean NOT NULL DEFAULT false
);
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('admin','member','viewer')),
  PRIMARY KEY (project_id,user_id)
);
CREATE INDEX project_members_by_user ON project_members(user_id,project_id) INCLUDE (role);
