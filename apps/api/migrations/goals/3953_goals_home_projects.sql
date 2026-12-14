CREATE TABLE goal_home_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT '',
  owner_id uuid NOT NULL REFERENCES users,
  restricted boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','on_track','at_risk','off_track','achieved','paused','dropped')),
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX goal_home_projects_by_name ON goal_home_projects(name,id);
CREATE INDEX goal_home_projects_owner ON goal_home_projects(owner_id);

CREATE TABLE goal_home_project_access (
  home_project_id uuid NOT NULL REFERENCES goal_home_projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('view','edit')),
  PRIMARY KEY(home_project_id,user_id)
);
CREATE INDEX goal_home_project_access_user ON goal_home_project_access(user_id,home_project_id);

CREATE TABLE goal_home_project_links (
  home_project_id uuid NOT NULL REFERENCES goal_home_projects ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  PRIMARY KEY(home_project_id,project_id)
);
CREATE INDEX goal_home_project_links_project ON goal_home_project_links(project_id,home_project_id);

CREATE TABLE goal_home_project_goals (
  home_project_id uuid NOT NULL REFERENCES goal_home_projects ON DELETE CASCADE,
  goal_id uuid NOT NULL REFERENCES project_goals ON DELETE CASCADE,
  PRIMARY KEY(home_project_id,goal_id)
);
CREATE INDEX goal_home_project_goals_goal ON goal_home_project_goals(goal_id,home_project_id);

CREATE TABLE goal_home_project_followers (
  home_project_id uuid NOT NULL REFERENCES goal_home_projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  following boolean NOT NULL DEFAULT true,
  PRIMARY KEY(home_project_id,user_id)
);
CREATE INDEX goal_home_project_followers_user ON goal_home_project_followers(user_id,home_project_id) WHERE following;

CREATE TABLE goal_home_project_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  home_project_id uuid NOT NULL REFERENCES goal_home_projects ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users,
  status text NOT NULL CHECK (status IN ('pending','on_track','at_risk','off_track','achieved','paused','dropped')),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX goal_home_project_updates_feed ON goal_home_project_updates(home_project_id,created_at DESC,id DESC);
CREATE INDEX goal_home_project_updates_retention ON goal_home_project_updates(created_at,id);
CREATE INDEX goal_home_project_updates_author ON goal_home_project_updates(author_id);
