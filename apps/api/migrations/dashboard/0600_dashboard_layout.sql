CREATE TABLE dashboards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  share_kind text NOT NULL DEFAULT 'private',
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  columns integer NOT NULL DEFAULT 1 CHECK (columns BETWEEN 1 AND 3),
  widgets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(widgets) = 'array'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (
    (share_kind IN ('private', 'all') AND project_id IS NULL AND group_id IS NULL)
    OR (share_kind = 'project' AND project_id IS NOT NULL AND group_id IS NULL)
    OR (share_kind = 'group' AND project_id IS NULL AND group_id IS NOT NULL)
  )
);
CREATE INDEX dashboards_by_owner ON dashboards(owner_id, name, id);
CREATE INDEX dashboards_by_project ON dashboards(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX dashboards_by_group ON dashboards(group_id) WHERE group_id IS NOT NULL;

CREATE TABLE dashboard_defaults (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  dashboard_id uuid NOT NULL REFERENCES dashboards ON DELETE CASCADE
);
CREATE INDEX dashboard_defaults_by_dashboard ON dashboard_defaults(dashboard_id);
