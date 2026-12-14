CREATE TABLE query_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 120)
);
CREATE TABLE query_group_members (
  group_id uuid NOT NULL REFERENCES query_groups ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (group_id,user_id)
);
CREATE INDEX query_groups_by_user ON query_group_members(user_id,group_id);

CREATE TABLE query_saved_filters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  q text NOT NULL CHECK (length(q) <= 8192),
  share_kind text NOT NULL CHECK (share_kind IN ('private','all','project','group')),
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  group_id uuid REFERENCES query_groups ON DELETE CASCADE,
  CHECK ((share_kind='project') = (project_id IS NOT NULL)),
  CHECK ((share_kind='group') = (group_id IS NOT NULL))
);
CREATE INDEX query_filters_by_name ON query_saved_filters(name,id);
CREATE INDEX query_filters_by_owner ON query_saved_filters(owner_id);
CREATE INDEX query_filters_by_project ON query_saved_filters(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX query_filters_by_group ON query_saved_filters(group_id) WHERE group_id IS NOT NULL;

CREATE TABLE query_filter_preferences (
  filter_id uuid NOT NULL REFERENCES query_saved_filters ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  favorite boolean NOT NULL DEFAULT false,
  subscribed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (filter_id,user_id)
);
