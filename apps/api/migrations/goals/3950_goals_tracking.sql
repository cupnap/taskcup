CREATE TABLE project_goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT '',
  parent_id uuid,
  owner_id uuid NOT NULL REFERENCES users,
  target_date date,
  archived_at timestamptz,
  status text NOT NULL DEFAULT 'pending',
  version integer NOT NULL DEFAULT 1,
  CHECK (status IN ('pending','on_track','at_risk','off_track','achieved','paused','dropped')),
  CHECK (parent_id IS DISTINCT FROM id),
  UNIQUE (project_id,id),
  FOREIGN KEY (project_id,parent_id) REFERENCES project_goals(project_id,id) ON DELETE CASCADE
);
CREATE INDEX project_goals_by_name ON project_goals(project_id,name,id);
CREATE INDEX project_goals_by_parent ON project_goals(project_id,parent_id,name,id);
CREATE INDEX project_goals_by_owner ON project_goals(owner_id);

CREATE TABLE goal_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  goal_id uuid NOT NULL REFERENCES project_goals ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  changes jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX goal_history_by_goal ON goal_history(goal_id,created_at DESC,id DESC);
CREATE INDEX goal_history_retention ON goal_history(created_at,id);
CREATE INDEX goal_history_by_actor ON goal_history(actor_id);

CREATE TABLE goal_issue_links (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  goal_id uuid NOT NULL REFERENCES project_goals ON DELETE CASCADE,
  PRIMARY KEY(issue_id,goal_id)
);
CREATE INDEX goal_issue_links_by_goal ON goal_issue_links(goal_id,issue_id);

CREATE TABLE goal_status_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  goal_id uuid,
  author_id uuid NOT NULL REFERENCES users,
  status text NOT NULL CHECK (status IN ('pending','on_track','at_risk','off_track','achieved','paused','dropped')),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id,goal_id) REFERENCES project_goals(project_id,id) ON DELETE CASCADE
);
CREATE INDEX goal_status_updates_feed ON goal_status_updates(project_id,goal_id,created_at DESC,id DESC);
CREATE INDEX goal_status_updates_retention ON goal_status_updates(created_at,id);
CREATE INDEX goal_status_updates_author ON goal_status_updates(author_id);

CREATE TABLE goal_project_followers (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY(project_id,user_id)
);
CREATE INDEX goal_project_followers_by_user ON goal_project_followers(user_id,project_id);

CREATE TABLE goal_followers (
  goal_id uuid NOT NULL REFERENCES project_goals ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY(goal_id,user_id)
);
CREATE INDEX goal_followers_by_user ON goal_followers(user_id,goal_id);
